import {
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type FocusEvent,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type Ref,
	type RefObject
} from "react"
import { flushSync } from "react-dom"
import { isTypedCharacter } from "../../core/sheet/grid/navigation"
import { cellName } from "../../core/sheet/refs/cellRef"
import { cycleReference } from "../../core/sheet/refs/formulaRefs"
import { MAX_RESIZE_TARGETS, clampSize, resizeTargets } from "../../core/sheet/sizes/sizes"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetAxis,
	type SheetCommand,
	type SheetFormatPatch,
	type SheetId,
	type SheetLayout,
	type SheetRange
} from "../../core/sheet/protocol"
import type { FillDirection } from "../../core/sheet/fill/fill"
import type {} from "../../core/xlsx/edit/outline"
import type {} from "../../core/xlsx/edit/calculation"
import type { FontAssets } from "../../core/fonts/index"
import { autofitSizes } from "./autofit"
import {
	BORDER_SLOP,
	cellSpot,
	draggable,
	dragKeys,
	dropAt,
	dropRange,
	moveCommand,
	onBorder,
	sameDrop,
	type CellSpot,
	type DragDrop
} from "./cellDrag"
import { dragEdge, dragOvershoot, startsScrolled, type DragStart } from "./dragScroll"
import type { SheetMoveCommand } from "../../core/sheet/move/plan"
import { isImeKeydown } from "@filen/shared/keymap"
import {
	APP_SHORTCUTS,
	SHORTCUT_FORMATS,
	dateEntry,
	isMacPlatform,
	shortcutOf,
	timeEntry,
	type SheetKeyBindings,
	type SheetShortcut
} from "./keys"
import {
	editorBackdrop,
	extensionParts,
	type GridRect,
	type SheetCellDrag,
	type SheetCellPointer,
	type SheetCellPointerResult,
	type SheetGridExtension
} from "./layers"
import { fillDownTo, fillHandleShown, fillLeft, fillTarget, sameRange } from "./fill"
import {
	TEXT_KINDS,
	canEditSnapshot,
	celllessSheet,
	type GridAxes,
	type GridEditing,
	type GridResizeDraft,
	type SheetGridModel,
	type SheetGridSizes
} from "./model"
import { extendFrom, keyMove, mergeAt, mergeStart, pageStep, screenCol, stepFrom, type GridKey, type GridKeyMove } from "./navigation"
import { sheetFaces } from "./paint/faces"
import { GridRenderer, type GridHit } from "./renderer"
import {
	addSelection,
	axisMove,
	axisSelection,
	cellSelection,
	extendAround,
	extendAxis,
	movingEnd,
	outlineCommand,
	spanOf,
	wholeAxis,
	type GridPoint,
	type GridSelection
} from "./selection"
import { settled } from "./settled"
import { entryInput, entryText } from "./tiles"
import type { GridView } from "./view"
import {
	DOUBLE_TAP_MS,
	LONG_PRESS_MS,
	dragStartHandle,
	isDoubleTap,
	isSoleCell,
	isTap,
	stillPressed,
	type TouchPress,
	type TouchTap
} from "./touch/gestures"

// The grid: canvases drawn by GridRenderer under a scroller that holds only an empty extent, so no cell is a
// React component or a DOM node. React renders what changes with the selection or the entry: the in-cell editor
// (a textarea, so an input method composes in place), the accessible active cell the grid's
// aria-activedescendant names, a live region saying the active cell, and a resize's size tip. Unstyled: the look
// is css/sheet.css and its --fo-sheet-* variables.

export interface SheetGridHandle {
	focus(): void
	// Scrolls a cell into view.
	reveal(point: GridPoint): void
	// Selects a cell and scrolls to it (the name box, Ctrl+G).
	goTo(point: GridPoint): void
	hit(clientX: number, clientY: number): GridHit | null
	// A cell's (or its merge's) box in CSS pixels from the grid's top left, as shown (mirrored in a right-to-left
	// sheet); null when it is not on screen. For overlays placed in the grid (SheetGrid's children).
	cellRect(point: GridPoint): GridRect | null
	// The same box in client coordinates (a popover's anchor).
	clientRect(point: GridPoint): DOMRect | null
	// Called after every frame drawn (a scroll, a zoom, a sheet switch): overlays re-place themselves from cellRect
	// without a React render.
	onFrame(listener: () => void): () => void
	// Opens the active cell's entry from a control's press (a touch menu's Edit): the soft keyboard comes up, as the
	// grid's hidden input takes focus within the press before the entry does. False when it cannot be edited.
	editActive(): boolean
	// What of a range is on screen, as cellRect gives a cell's (a menu's anchor); null when none of it is.
	rangeRect(range: SheetRange): GridRect | null
	// A key in another field that edits the open entry (a formula bar, marked data-sheet-editor), handled as the
	// in-cell editor handles it: Enter and Tab step as in the grid, Ctrl+Enter fills the selection, Alt+Enter breaks
	// the line, F4 cycles a reference, the date and time shortcuts type at the caret.
	editorKey(event: KeyboardEvent<HTMLTextAreaElement>): void
	// The grid's renderer: what the drawings and the app's overlays place themselves by.
	readonly renderer: GridRenderer
}

export interface SheetGridProps {
	readonly grid: SheetGridModel
	readonly label: string
	readonly editorLabel: string
	readonly className?: string
	// What the live region says for the active cell; "<name> <text>" without it.
	readonly describeCell?: (name: string, text: string) => string
	// What it adds for a selection of more than one cell (its last range, as "A1:C3"); the range alone without it.
	readonly describeSelection?: (range: string) => string
	// The touch menu (Cut, Copy, Paste, Select all, Edit) is asked for (true: a long press, a tap on the cell that
	// is the selection, a touch handle let go) or should go (false: a press or key elsewhere, an entry opening). It
	// is about the selection at the time it is asked for; the app places it with rangeRect.
	readonly onTouchMenu?: (shown: boolean) => void
	// A resize's size tip; none without it.
	readonly resizeLabel?: (axis: SheetAxis, px: number) => string
	// Sees every grid key first: true takes it (clipboard, shortcuts the app owns).
	readonly onKey?: (event: KeyboardEvent<HTMLDivElement>) => boolean
	// Sees every editor key first: true takes it (formula autocomplete).
	readonly onEditorKey?: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean
	// Sees every keyboard shortcut (keys.ts) first: true takes it. The ones only an app can do (Find, Save, dialogs)
	// do nothing unless it takes them.
	readonly onShortcut?: (shortcut: SheetShortcut) => boolean
	// The shortcuts' keys over the table's (a user's bindings, keys.ts); the same object while they stay the same.
	readonly bindings?: SheetKeyBindings
	// The number formats the format shortcuts apply over the table's en-US ones (SHORTCUT_FORMATS): the locale's
	// currency, date and time.
	readonly numberFormats?: Readonly<Partial<Record<SheetShortcut, string>>>
	// Command is the primary modifier, as on a Mac (detected from the platform when absent).
	readonly mac?: boolean
	// A drag of the selection's border dropped over cells holding data (cellDrag.ts): the app asks Excel's "There's
	// already data here. Do you want to replace it?" and calls `replace` on OK. Without it the refusal goes to the
	// model's refusal handler.
	readonly onConfirmReplace?: (replace: () => void) => void
	// A double-click (or double-tap) on a cell: true takes it, else the cell's entry opens.
	readonly onCellActivate?: (point: GridPoint) => boolean
	// A selection made with the pointer is let go: a press or drag over cells or headers, a tap, a touch handle. True
	// takes it (the touch menu is not asked for), as the Format Painter takes the selection it paints. Not called for a
	// press made while an entry is open: that press points (a formula's reference) or commits the entry.
	readonly onSelectEnd?: () => boolean
	// Format Painter is on: a press selects what the painter paints, so the selection's border does not drag, the
	// fill handle hides and extensions' presses (a filter button, a checkbox) are not asked, unless an entry is open
	// (a formula's pointing is the extensions').
	readonly painting?: boolean
	// Change it when the app's theme changes: the canvas reads the --fo-sheet-* variables again.
	readonly themeKey?: string | number
	// The app's size layer, for sessions that cannot hold sizes (text files, view-only workbooks): hand in a new
	// object whenever its sizes change.
	readonly sizes?: SheetGridSizes
	// Features' paint layers, cell decorators and pointer hooks (layers.ts), in order. A new list (or a new layer in
	// it) repaints.
	readonly extensions?: readonly SheetGridExtension[]
	// Where the app serves the bundled fonts: cell text draws in the faces that stand in for the fonts the file names
	// (paint/faces.ts). Without it, in the fonts installed. The same object for the page.
	readonly fonts?: FontAssets
	// Overlays over the cells (under the editor), in a layer that passes the pointer through except where a child
	// takes it: placed with the handle's cellRect, re-placed on its onFrame.
	readonly children?: ReactNode
	readonly ref?: Ref<SheetGridHandle>
}

interface Drag {
	readonly pointerId: number
	readonly kind: "cells" | "rows" | "cols"
	// Where the range goes from: a Shift+press's own may have gone from the active cell instead (extendAround), and the
	// drag back goes from here again.
	readonly anchor: GridPoint
	readonly from: DragStart
	// The cell the pointer reached.
	at: GridPoint
}

interface Resize {
	readonly pointerId: number
	readonly axis: SheetAxis
	readonly index: number
	readonly targets: readonly number[]
	// Pixels at 100 %.
	readonly start: number
	readonly origin: number
	readonly scale: number
	draft: GridResizeDraft | null
}

// A fill-handle drag: the selection it started from, what it would fill now, and the cell the pointer was last on.
interface FillDrag {
	readonly pointerId: number
	readonly source: SheetRange
	readonly from: DragStart
	target: SheetRange
	at: GridPoint
}

// A finger on the cells: its long press is timed while it stays put.
interface Press extends TouchPress {
	timer: ReturnType<typeof setTimeout> | null
	// The long press fired: the release is no tap.
	held: boolean
	// After the long press, a move drags the selection (cellDrag.ts) from this cell.
	grab: GridPoint | null
}

// A drag of the selection by its border (cellDrag.ts): the block, the cell it was grabbed by, the cell and spot the
// pointer was last on, the keys last read, and where the block would land.
interface CellDrag {
	readonly pointerId: number
	readonly source: SheetRange
	readonly grab: GridPoint
	readonly from: DragStart
	at: GridPoint
	cell: SheetRange
	spot: CellSpot | null
	copy: boolean
	insert: boolean
	drop: DragDrop
}

// A touch handle being dragged: the range it started from.
interface HandleDrag {
	readonly pointerId: number
	readonly range: SheetRange
	readonly from: DragStart
	at: GridPoint
}

// A copy, cut or paste that waited: a paste with what its clipboard held.
interface HeldClipboard {
	readonly clipboard: string
	readonly text: string
	readonly html: string
}

// A selection on its way (Ctrl+arrow, Ctrl+A): asked of the session on `sheet` with the user's selection moves counted
// (`moves`). The keys pressed before the answer (and the clipboard events of some) wait in `keys` and act on what it
// selects. `keepsActive`: it moves no active cell.
interface Jump {
	readonly sheet: SheetId
	readonly moves: number
	readonly keepsActive: boolean
	readonly keys: (KeyboardEventInit | HeldClipboard)[]
}

// An insert's spot before the pointer has crossed a cell: the gridline above it.
const NO_SPOT: CellSpot = { edge: "top", below: false, after: false }

// How near a header edge a pointer resizes, in pixels.
const EDGE_SLOP = 4
// Selection drag past the edge scrolls this share of the overshoot per frame.
const AUTOSCROLL_RATE = 0.4

const FORMAT_SHORTCUTS: ReadonlySet<SheetShortcut> = new Set<SheetShortcut>([
	"bold",
	"italic",
	"underline",
	"strikethrough",
	"formatGeneral",
	"formatCurrency",
	"formatPercent",
	"formatScientific",
	"formatDate",
	"formatTime",
	"formatNumber"
])

const FILL_DIRECTIONS: Readonly<Record<"fillDown" | "fillRight" | "fillUp" | "fillLeft", FillDirection>> = {
	fillDown: "down",
	fillRight: "right",
	fillUp: "up",
	fillLeft: "left"
}

// The shortcuts a chartsheet (no cells) keeps: the workbook's, not a cell's.
const CELLLESS_SHORTCUTS: ReadonlySet<SheetShortcut> = new Set<SheetShortcut>([
	"undo",
	"redo",
	"save",
	"saveAs",
	"exportPdf",
	"zoomIn",
	"zoomOut",
	"zoomReset",
	"renameSheet",
	"deleteSheet",
	"print",
	"newSheet",
	"nextSheet",
	"previousSheet",
	"goTo"
])

const WHOLE_SHEET: SheetRange = { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }

// Cells a move on a protected sheet passes over looking for one it may select.
const MAX_PROTECTED_STEPS = 1024

// The keys beside shortcuts and characters that wait for a selection on its way, and how many wait (a key held down
// repeats).
const HELD_KEYS: ReadonlySet<string> = new Set([
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
	"Home",
	"End",
	"PageUp",
	"PageDown",
	"Tab",
	"Enter",
	"Backspace",
	"Delete",
	"F2"
])
const MAX_HELD_KEYS = 256

// The shortcuts that do not wait for it: the workbook's and the view's, and those that take focus elsewhere, where the
// keys after them belong (the grid's blur drops what waits).
const UNHELD_SHORTCUTS: ReadonlySet<SheetShortcut> = new Set<SheetShortcut>([
	"find",
	"findNext",
	"findPrevious",
	"replace",
	"goTo",
	"nextPane",
	"previousPane",
	"selectObject",
	"nextSheet",
	"previousSheet",
	"newSheet",
	"renameSheet",
	"deleteSheet",
	"duplicateSheet",
	"moveSheetLeft",
	"moveSheetRight",
	"hideSheet",
	"unhideSheet",
	"protectSheet",
	"save",
	"saveAs",
	"print",
	"exportCsv",
	"exportPdf",
	"zoomIn",
	"zoomOut",
	"zoomReset"
])

// The app's shortcuts that change the selected cells and leave focus on them. After any other the app took, the keys
// that waited behind it are dropped: they may be meant for a dialog, which takes focus later than its shortcut.
const IN_PLACE_SHORTCUTS: ReadonlySet<SheetShortcut> = new Set<SheetShortcut>([
	"fontGrow",
	"fontShrink",
	"wrap",
	"alignLeft",
	"alignCenter",
	"alignRight",
	"indentDecrease",
	"indentIncrease",
	"decimalsIncrease",
	"decimalsDecrease",
	"clearFormats",
	"clearAll",
	"borderOutline",
	"borderNone",
	"hideRows",
	"hideColumns",
	"unhideRows",
	"unhideColumns"
])

// The grid's own on whole rows and columns, the app's dialog on cells.
const ASKING_SHORTCUTS: ReadonlySet<SheetShortcut> = new Set<SheetShortcut>(["insertCells", "deleteCells"])

const CLIPBOARD_EVENTS = ["copy", "cut", "paste"] as const

// The selection on its way, unless the user moved the selection or the sheet otherwise since it was asked for: then it
// is dropped with the keys that waited.
function jumpUnderWay(jump: RefObject<Jump | null>, grid: SheetGridModel): Jump | null {
	const waiting = jump.current

	if (waiting === null) return null

	if (grid.getSnapshot().sheet === waiting.sheet && grid.selectionMoves() === waiting.moves) return waiting

	jump.current = null

	return null
}

function defaultDescription(name: string, text: string): string {
	return text === "" ? name : `${name} ${text}`
}

// What the live region says of a selection beyond its active cell: its last range, once it holds more than one cell.
function selectionPhrase(selection: GridSelection, describeSelection: ((range: string) => string) | undefined): string | null {
	const lastRange = selection.ranges[selection.ranges.length - 1]
	const many =
		lastRange !== undefined &&
		(selection.ranges.length > 1 || lastRange.endRow > lastRange.startRow || lastRange.endCol > lastRange.startCol)

	if (lastRange === undefined || !many) return null

	return describeSelection === undefined ? rangeName(lastRange) : describeSelection(rangeName(lastRange))
}

interface CellEditorProps {
	readonly id: string
	readonly label: string
	readonly text: string
	readonly invalid: boolean
	// Drawn under the text, which is then clear (layers.ts editorText); null for plain text.
	readonly backdrop: ReactNode | null
	readonly element: (element: HTMLDivElement | null) => void
	readonly onText: (text: string) => void
	readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
	readonly onBlur: (event: FocusEvent<HTMLTextAreaElement>) => void
}

function inRange(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

type SelectMove = Extract<GridKeyMove, { readonly kind: "select" }>

// Whether a range holds the whole column (row) `index`.
function holdsWhole(range: SheetRange, axis: SheetAxis, index: number): boolean {
	return axis === "cols"
		? range.startRow === 0 && range.endRow >= SHEET_MAX_ROWS - 1 && index >= range.startCol && index <= range.endCol
		: range.startCol === 0 && range.endCol >= SHEET_MAX_COLS - 1 && index >= range.startRow && index <= range.endRow
}

function rangeName(range: SheetRange): string {
	return `${cellName(range.startRow, range.startCol)}:${cellName(range.endRow, range.endCol)}`
}

// Whether the engine sizes the editor to its entry (css/sheet.css, field-sizing: content; Chrome 123, Firefox 152,
// Safari 26.2). Where it does not, the editor measures its entry itself.
const FIELD_SIZING = typeof CSS !== "undefined" && CSS.supports("field-sizing", "content")

// Sizes `input` to its entry where field-sizing does not: shrunk to its min sizes, then as large as what it scrolls
// (border-box, no border: the scroll size is the box's); the CSS min and max sizes clamp what is written.
function sizeToEntry(input: HTMLTextAreaElement): void {
	input.style.width = "0px"
	input.style.height = "0px"

	const width = input.scrollWidth
	const height = input.scrollHeight

	input.style.width = `${String(width)}px`
	input.style.height = `${String(height)}px`
}

// The in-cell editor. It exists only while an entry is typed, and takes focus as it appears (in the same task, so
// a composition started by the key that opened it lands here), with the caret after what it starts from. The
// renderer places its box, which the textarea sizes; a backdrop fills the same box with the same font and padding
// and moves with the textarea's scroll, so its glyphs sit under the textarea's clear ones. While an input method
// composes the textarea's own text shows (its underline and candidates are the input method's).
function CellEditor({ id, label, text, invalid, backdrop, element, onText, onKeyDown, onBlur }: CellEditorProps) {
	const boxRef = useRef<HTMLDivElement>(null)
	const inputRef = useRef<HTMLTextAreaElement>(null)
	const layerRef = useRef<HTMLDivElement>(null)
	const [composing, setComposing] = useState(false)
	const colored = backdrop !== null && !composing

	useLayoutEffect(() => {
		const input = inputRef.current

		input?.focus({ preventScroll: true })
		input?.setSelectionRange(input.value.length, input.value.length)
	}, [])

	useLayoutEffect(() => {
		element(boxRef.current)

		return () => element(null)
	}, [element])

	function follow(): void {
		const input = inputRef.current
		const layer = layerRef.current

		if (input !== null && layer !== null)
			layer.style.transform = `translate(${String(-input.scrollLeft)}px, ${String(-input.scrollTop)}px)`
	}

	// Without field-sizing: sized to the entry as it changes, and again as the renderer places the box anew (its font
	// and the min and max sizes follow the zoom and the scroll).
	useLayoutEffect(() => {
		const input = inputRef.current

		if (!FIELD_SIZING && input !== null) sizeToEntry(input)
	}, [text])

	useLayoutEffect(() => {
		const box = boxRef.current
		const input = inputRef.current

		if (FIELD_SIZING || box === null || input === null) return

		const observer = new MutationObserver(() => sizeToEntry(input))

		observer.observe(box, { attributes: true, attributeFilter: ["style"] })

		return () => observer.disconnect()
	}, [])

	// A backdrop appearing over an editor already scrolled starts where it is.
	useLayoutEffect(() => {
		if (colored) follow()
	}, [colored])

	return (
		<div
			ref={boxRef}
			className="fo-sheet-editor-box"
			data-colored={colored ? "" : undefined}
		>
			{colored ? (
				<div
					className="fo-sheet-editor-backdrop"
					aria-hidden="true"
				>
					<div ref={layerRef}>{backdrop}</div>
				</div>
			) : null}
			<textarea
				ref={inputRef}
				id={id}
				data-sheet-editor=""
				className="fo-sheet-editor"
				aria-label={label}
				aria-invalid={invalid}
				spellCheck={false}
				autoComplete="off"
				rows={1}
				value={text}
				onChange={event => onText(event.target.value)}
				onKeyDown={onKeyDown}
				onBlur={onBlur}
				onScroll={colored ? follow : undefined}
				onCompositionStart={() => setComposing(true)}
				onCompositionEnd={() => setComposing(false)}
			/>
		</div>
	)
}

export function SheetGrid({
	grid,
	label,
	editorLabel,
	className,
	describeCell,
	describeSelection,
	onTouchMenu,
	resizeLabel,
	onKey,
	onEditorKey,
	onShortcut,
	bindings,
	numberFormats,
	mac,
	onConfirmReplace,
	onCellActivate,
	onSelectEnd,
	painting,
	themeKey,
	sizes,
	extensions,
	fonts,
	children,
	ref
}: SheetGridProps) {
	const snapshot = useSyncExternalStore(grid.subscribe, grid.getSnapshot, grid.getSnapshot)
	const [owned, setOwned] = useState(() => ({ grid, renderer: new GridRenderer(grid) }))
	// The live region's selection phrase while a pointer drags the selection (undefined: no drag).
	const [heldPhrase, setHeldPhrase] = useState<string | null | undefined>(undefined)
	let current = owned

	// A new model replaces the renderer during render; the old one detaches with its effect.
	if (owned.grid !== grid) {
		current = { grid, renderer: new GridRenderer(grid) }
		setOwned(current)
	}

	const renderer = current.renderer
	const rootRef = useRef<HTMLDivElement>(null)
	const scrollerRef = useRef<HTMLDivElement>(null)
	const extentRef = useRef<HTMLDivElement>(null)
	const cellsRef = useRef<HTMLCanvasElement>(null)
	const chromeRef = useRef<HTMLCanvasElement>(null)
	const activeRef = useRef<HTMLDivElement>(null)
	const tipRef = useRef<HTMLDivElement>(null)
	const handleRef = useRef<HTMLDivElement>(null)
	const fillRef = useRef<FillDrag | null>(null)
	const cellDragRef = useRef<CellDrag | null>(null)
	// While a held finger may drag the selection: the browser must not pan it (a touchmove listener only then).
	const panGuardRef = useRef<(() => void) | null>(null)
	const dragRef = useRef<Drag | null>(null)
	const resizeRef = useRef<Resize | null>(null)
	const pressRef = useRef<Press | null>(null)
	const lastTapRef = useRef<TouchTap | null>(null)
	// A tap on the cell that is the selection asks for the menu once no second tap made it a double tap.
	const menuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	// The selection was last made by touch: it shows the start handle.
	const touchModeRef = useRef(false)
	const lastPointerRef = useRef<string>("")
	// An entry was open when the last press began.
	const entryPressRef = useRef(false)
	const startHandleRef = useRef<HTMLDivElement>(null)
	const handleDragRef = useRef<HandleDrag | null>(null)
	const sinkRef = useRef<HTMLInputElement>(null)
	const autoscrollRef = useRef<{ frame: number; x: number; y: number } | null>(null)
	const jumpRef = useRef<Jump | null>(null)
	// The Format Painter is on; the frames' handle placing reads it.
	const paintingRef = useRef(painting)
	// A press an extension took, the cell it was told, and the one its pointer was last on.
	const takenRef = useRef<{ pointerId: number; drag: SheetCellDrag; pressed: GridPoint; at: GridPoint } | null>(null)
	// The cell a mouse or pen hovers and the one the extensions' "hover" was told (its merge's first), or null off the
	// cells.
	const hoverRef = useRef<{ row: number; col: number; told: GridPoint } | null>(null)
	const parts = extensionParts(extensions)
	const ids = useId()
	const activeId = `${ids}-active`
	const editorId = `${ids}-editor`
	const { selection, editing, active, layout } = snapshot
	// Its own value, so the editor renders again only when it changes: a render while a key's input is on its way
	// (before onChange reads it) would put back the text it held.
	const backdrop = editing === null ? null : editorBackdrop(extensions, editing.text)
	const describe = describeCell ?? defaultDescription
	const activeAt = mergeStart(selection.active, layout === null ? [] : grid.merges(layout))
	const cellText = describe(cellName(activeAt.row, activeAt.col), active.text)
	// While a pointer drags the selection wider, the range said is the one it started from: the range it settles on
	// is said once, when the pointer lets go (a drag would say every range it passes through).
	const phrase = heldPhrase === undefined ? selectionPhrase(selection, describeSelection) : heldPhrase
	// A chartsheet has no active cell to say.
	const cellless = celllessSheet(snapshot)
	const liveText = cellless ? "" : phrase === null ? cellText : `${cellText}, ${phrase}`
	const readOnly = !canEditSnapshot(snapshot)
	const onMac = mac ?? isMacPlatform()

	// Shown at the corner of a single selection while it can be edited and no entry is open; kept while dragged.
	function placeHandle(): void {
		const element = handleRef.current

		if (element === null) return

		const snapshot = grid.getSnapshot()
		const fill = fillRef.current
		const range = fill?.source ?? fillHandleShown(snapshot.selection.ranges)
		const corner =
			range === null ||
			(fill === null && (snapshot.editing !== null || !canEditSnapshot(snapshot) || grid.cellless() || paintingRef.current))
				? null
				: renderer.cornerOf(range)

		if (corner === null) {
			if (!element.hidden) element.hidden = true

			return
		}

		element.hidden = false
		element.style.transform = `translate(${String(corner.x)}px, ${String(corner.y)}px)`
	}

	// Shown at the start corner of a single selection a finger made while no entry is open; kept while dragged.
	function placeStartHandle(): void {
		const element = startHandleRef.current

		if (element === null) return

		const snapshot = grid.getSnapshot()
		const drag = handleDragRef.current
		const range = fillHandleShown(snapshot.selection.ranges)
		const corner =
			range === null || (drag === null && (!touchModeRef.current || snapshot.editing !== null || grid.cellless()))
				? null
				: renderer.startCornerOf(range)

		if (corner === null) {
			if (!element.hidden) element.hidden = true

			return
		}

		element.hidden = false
		element.style.transform = `translate(${String(corner.x)}px, ${String(corner.y)}px)`
	}

	function placeHandles(): void {
		placeHandle()
		placeStartHandle()
	}

	useLayoutEffect(() => {
		const root = rootRef.current
		const scroller = scrollerRef.current
		const extent = extentRef.current
		const cells = cellsRef.current
		const chrome = chromeRef.current
		const activeCell = activeRef.current

		if (root === null || scroller === null || extent === null || cells === null || chrome === null || activeCell === null)
			return undefined

		renderer.attach({ root, scroller, extent, cells, chrome, active: activeCell }, fonts === undefined ? null : sheetFaces(fonts))

		// Rows fit the wrapped text an edit changes, measured as the renderer draws it (rowFit.ts).
		const unmeasure = grid.measureWith({ measurer: () => renderer.measurerFor(), font: () => renderer.themeFont() })
		// The handles follow the selection's corners on every frame.
		const unframe = renderer.onFrame(placeHandles)

		return () => {
			unframe()
			unmeasure()
			renderer.dispose()
		}
	}, [grid, renderer, fonts])

	useEffect(() => {
		if (themeKey !== undefined) renderer.refreshTheme()
	}, [renderer, themeKey])

	// An entry opening, the grid turning read-only or the Format Painter going on hides the handles without a frame.
	useLayoutEffect(() => {
		paintingRef.current = painting
		placeHandles()
	})

	// An entry opening puts the touch menu away.
	const entryOpen = editing !== null

	useEffect(() => {
		if (entryOpen) onTouchMenu?.(false)
	}, [entryOpen, onTouchMenu])

	useLayoutEffect(() => {
		renderer.setExtensions(parts)
		grid.setEntryHooks(parts.entries)
	}, [renderer, grid, parts])

	// Before the frame, so a resize's draft never shows the old size for a frame.
	useLayoutEffect(() => {
		grid.setSizes(sizes ?? null)
	}, [grid, sizes])

	useEffect(
		() => () => {
			const autoscroll = autoscrollRef.current

			if (autoscroll !== null) cancelAnimationFrame(autoscroll.frame)

			const press = pressRef.current

			if (press?.timer !== null && press?.timer !== undefined) clearTimeout(press.timer)
			if (menuTimerRef.current !== null) clearTimeout(menuTimerRef.current)

			panGuardRef.current?.()
		},
		[]
	)

	// Copy, cut and paste act on the selection too, but as events of their own: they wait with the keys. Taken on the way
	// down, before the app's listener on the document; Firefox sends them to the body.
	useEffect(() => {
		function holdClipboard(event: ClipboardEvent): void {
			const waiting = document.activeElement === scrollerRef.current ? jumpUnderWay(jumpRef, grid) : null

			if (waiting === null) return

			event.preventDefault()
			event.stopPropagation()

			if (waiting.keys.length < MAX_HELD_KEYS)
				waiting.keys.push({
					clipboard: event.type,
					text: event.clipboardData?.getData("text/plain") ?? "",
					html: event.clipboardData?.getData("text/html") ?? ""
				})
		}

		for (const type of CLIPBOARD_EVENTS) document.addEventListener(type, holdClipboard, true)

		return () => {
			for (const type of CLIPBOARD_EVENTS) document.removeEventListener(type, holdClipboard, true)
		}
	}, [grid])

	function merges(): readonly SheetRange[] {
		const current = grid.getSnapshot().layout

		return current === null ? [] : grid.merges(current)
	}

	// The cell a pointer's cell stands for: the first of its merge, which holds what the merge shows.
	function cellAt(row: number, col: number): GridPoint {
		return mergeStart({ row, col }, merges())
	}

	// The cell a selection (or an extension's drag) from `anchor` runs to: the pointer's own, so a key goes on from
	// there, save in the anchor's merge, which is one cell.
	function focusAt(anchor: GridPoint, point: GridPoint): GridPoint {
		const merge = mergeAt(merges(), anchor.row, anchor.col)

		return merge !== undefined && inRange(merge, point.row, point.col) ? anchor : point
	}

	function focusGrid(): void {
		scrollerRef.current?.focus({ preventScroll: true })
	}

	// A selection the user made: none on a cell sheet protection keeps from being selected.
	// `tabFrom`: the move is a Tab from that cell (Enter after a run of them goes back to the column it began in).
	// Answers whether it was taken.
	function select(next: GridSelection, reveal: GridPoint | null, tabFrom?: GridPoint): boolean {
		const taken = grid.choose(next, tabFrom)

		if (taken && reveal !== null) renderer.reveal(reveal)

		return taken
	}

	// The active cell for a click on a column (row) header: the first row (column) on screen.
	function headerActive(kind: "rows" | "cols", index: number): GridPoint {
		const view = renderer.currentView()

		return kind === "cols"
			? { row: view === null ? 0 : view.rows.frozen > 0 ? view.rows.frozenFirst : view.rows.first, col: index }
			: { row: index, col: view === null ? 0 : view.cols.frozen > 0 ? view.cols.frozenFirst : view.cols.first }
	}

	// A selection let go, told to onSelectEnd unless an entry was open as the press began or is open still.
	function selectEnd(): boolean {
		if (entryPressRef.current || grid.getSnapshot().editing !== null) return false

		return onSelectEnd?.() === true
	}

	// Selects what a press is on: what a drag from there extends, "all" for the corner; null when nothing was selected.
	function selectHit(hit: GridHit, shift: boolean, add: boolean): Drag["kind"] | "all" | null {
		const current = grid.getSnapshot().selection

		switch (hit.kind) {
			case "corner":
				return select(
					{
						active: { row: 0, col: 0 },
						anchor: { row: 0, col: 0 },
						focus: { row: SHEET_MAX_ROWS - 1, col: SHEET_MAX_COLS - 1 },
						ranges: [{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }]
					},
					null
				)
					? "all"
					: null
			case "colHeader": {
				const next = shift
					? extendAxis(current, "cols", hit.col)
					: axisSelection("cols", hit.col, hit.col, headerActive("cols", hit.col), add ? current : null)

				return select(next, null) ? "cols" : null
			}
			case "rowHeader": {
				const next = shift
					? extendAxis(current, "rows", hit.row)
					: axisSelection("rows", hit.row, hit.row, headerActive("rows", hit.row), add ? current : null)

				return select(next, null) ? "rows" : null
			}
			case "cell": {
				const point = cellAt(hit.row, hit.col)
				const next = shift
					? extendAround(current, focusAt(current.anchor, { row: hit.row, col: hit.col }), merges())
					: add
						? addSelection(current, point, merges())
						: cellSelection(point, merges())

				return select(next, null) ? "cells" : null
			}
			case "outline":
				return null
		}
	}

	// --- Resizing ---

	function canResize(): boolean {
		return grid.canResize()
	}

	// What a resize or fit of `index` applies to: the visible columns (rows) of every whole-column (row) range when one
	// holds it, that range's first (a fit measures only so many); of that range alone when all are more than one resize
	// takes.
	function targetsFor(axis: SheetAxis, index: number): number[] {
		const { selection: current, sheet } = grid.getSnapshot()
		const held = current.ranges.findLast(range => holdsWhole(range, axis, index))

		if (held === undefined) return [index]

		const axes = grid.axes(sheet)
		const isHidden = (at: number): boolean => (axes === null ? false : (axis === "cols" ? axes.cols : axes.rows).hidden(at))
		const targets = new Set(resizeTargets(axis, index, held, true, isHidden))
		let count = 0

		for (const range of current.ranges) {
			const [start, end] = axis === "cols" ? [range.startCol, range.endCol] : [range.startRow, range.endRow]

			if (!holdsWhole(range, axis, start)) continue

			count += end - start + 1

			if (count > MAX_RESIZE_TARGETS) return resizeTargets(axis, index, held, true, isHidden)

			for (const target of resizeTargets(axis, start, range, true, isHidden)) targets.add(target)
		}

		return [...targets]
	}

	function startResize(event: PointerEvent<HTMLDivElement>, axis: SheetAxis, index: number): void {
		const { sheet } = grid.getSnapshot()
		const axes = grid.axes(sheet)

		if (axes === null) return

		event.preventDefault()
		event.currentTarget.setPointerCapture(event.pointerId)
		resizeRef.current = {
			pointerId: event.pointerId,
			axis,
			index,
			targets: targetsFor(axis, index),
			start: (axis === "cols" ? axes.cols : axes.rows).size(index) / axes.scale,
			origin: axis === "cols" ? event.clientX : event.clientY,
			scale: axes.scale,
			draft: null
		}
		renderer.setGuide({ axis, index })
	}

	// A column's edge in a right-to-left sheet is its left one: dragging it left widens the column.
	function resizeSize(resize: Resize, clientX: number, clientY: number): number {
		const moved = (resize.axis === "cols" ? clientX : clientY) - resize.origin
		const mirrored = resize.axis === "cols" && grid.layout(grid.getSnapshot().sheet)?.rightToLeft === true

		return clampSize(resize.axis, resize.start + (mirrored ? -moved : moved) / resize.scale)
	}

	function moveResize(resize: Resize, event: PointerEvent<HTMLDivElement>): void {
		const size = resizeSize(resize, event.clientX, event.clientY)
		const draft: GridResizeDraft = {
			sheet: grid.getSnapshot().sheet,
			axis: resize.axis,
			sizes: new Map(resize.targets.map(target => [target, size]))
		}

		resize.draft = draft
		grid.setDraft(draft)

		const tip = tipRef.current
		const local = renderer.local(event.clientX, event.clientY)

		if (tip !== null && local !== null && resizeLabel !== undefined) {
			tip.textContent = resizeLabel(resize.axis, size)
			tip.hidden = false
			tip.style.transform = `translate(${String(local.x + 12)}px, ${String(local.y + 12)}px)`
		}
	}

	function endResize(commit: PointerEvent<HTMLDivElement> | null): void {
		const resize = resizeRef.current

		resizeRef.current = null
		renderer.setGuide(null)

		if (tipRef.current !== null) tipRef.current.hidden = true
		if (resize === null) return

		const size = commit === null ? resize.start : resizeSize(resize, commit.clientX, commit.clientY)

		// A press that never moved (a click, or the first half of a double-click) resizes nothing.
		if (commit === null || Math.abs(size - Math.round(resize.start)) < 1) {
			grid.setDraft(null)

			return
		}

		const draft = resize.draft
		const sheet = grid.getSnapshot().sheet

		// The draft stays until the new sizes are the sheet's (the session's or the app's), so nothing flickers back.
		const done = (): void => {
			if (grid.getDraft() === draft) grid.setDraft(null)
		}

		grid.resize(sheet, resize.axis, Uint32Array.from(resize.targets), new Float32Array(resize.targets.length).fill(size)).then(
			done,
			done
		)
	}

	function autofit(axis: SheetAxis, index: number): void {
		const measurer = renderer.measurerFor()

		if (measurer === null || !canResize()) return

		const sheet = grid.getSnapshot().sheet

		void autofitSizes(grid, sheet, axis, targetsFor(axis, index), measurer, renderer.themeFont()).then(
			({ indices, sizes }) => {
				if (indices.length > 0) settled(grid.resize(sheet, axis, indices, sizes))
			},
			() => undefined
		)
	}

	// --- Pointer ---

	function stopAutoscroll(): void {
		const autoscroll = autoscrollRef.current

		if (autoscroll !== null) cancelAnimationFrame(autoscroll.frame)

		autoscrollRef.current = null
	}

	function extendDrag(drag: Drag, row: number | null, col: number | null): void {
		const current = { ...grid.getSnapshot().selection, anchor: drag.anchor }

		if (drag.kind === "cells") {
			drag.at = { row: row ?? drag.at.row, col: col ?? drag.at.col }

			const focus = focusAt(current.anchor, drag.at)

			if (focus.row !== current.focus.row || focus.col !== current.focus.col) grid.select(extendAround(current, focus, merges()))
		} else {
			const kind = drag.kind
			const index = kind === "cols" ? col : row

			if (index === null || index === (kind === "cols" ? current.focus.col : current.focus.row)) return

			grid.select(extendAxis(current, kind, index))
		}
	}

	// A fill-handle drag reaching `point`: what it would fill, previewed.
	function moveFill(fill: FillDrag, point: GridPoint): void {
		if (point.row === fill.at.row && point.col === fill.at.col) return

		fill.at = point
		fill.target = fillTarget(fill.source, point)
		renderer.setFillPreview(sameRange(fill.target, fill.source) ? null : fill.target)
	}

	// A touch start handle dragged to `point` (touch/gestures.ts): the selection runs from its end corner to it.
	function moveStartHandle(drag: HandleDrag, point: GridPoint): void {
		if (point.row === drag.at.row && point.col === drag.at.col) return

		drag.at = point
		grid.choose(dragStartHandle(grid.getSnapshot().selection, drag.range, point, merges()))
	}

	// --- Dragging the selection by its border (cellDrag.ts) ---

	function setCursor(cursor: string): void {
		const root = rootRef.current

		if (root !== null && root.dataset["cursor"] !== cursor) root.dataset["cursor"] = cursor
	}

	// The range a drag of the border would take: one range of a sheet whose cells can change while no entry is open; none
	// on a protected sheet, where Excel turns drag-and-drop off.
	function dragSource(): SheetRange | null {
		const snapshot = grid.getSnapshot()

		if (snapshot.editing !== null || grid.cellless() || !grid.canChange() || (snapshot.layout?.protection ?? null) !== null) return null

		return draggable(snapshot.selection.ranges)
	}

	// The range whose border the pointer is on, or null.
	function borderUnder(clientX: number, clientY: number): SheetRange | null {
		const source = dragSource()
		const local = source === null ? null : renderer.local(clientX, clientY)

		if (source === null || local === null) return null

		// Thinner on a grid zoomed out, whose cells are smaller.
		const slop = Math.max(1, BORDER_SLOP * Math.min(1, renderer.zoomPercent() / 100))

		return onBorder(renderer.laidRects(source), renderer.layoutX(local.x), local.y, slop) ? source : null
	}

	function cellOf(point: GridPoint): SheetRange {
		return (
			cellSelection(point, merges()).ranges[0] ?? { startRow: point.row, startCol: point.col, endRow: point.row, endCol: point.col }
		)
	}

	// Where the block would land now, shown (nothing where it would change nothing).
	function previewCellDrag(drag: CellDrag): void {
		drag.drop = dropAt(drag.source, drag.grab, drag.at, drag.insert ? (drag.spot ?? NO_SPOT) : null, drag.cell)
		renderer.setMovePreview(
			sameDrop(drag.source, drag.drop, drag.copy) ? null : { range: dropRange(drag.source, drag.drop.to), insert: drag.drop.insert }
		)
		setCursor(drag.copy ? "copy" : "move")
	}

	function releasePanGuard(): void {
		panGuardRef.current?.()
		panGuardRef.current = null
	}

	// Sends an edit, once the session was told the user set out to edit.
	function edit(run: () => Promise<unknown> | null): void {
		if (!grid.canChange()) return

		void grid.intent()

		const sent = run()

		if (sent !== null) settled(sent)
	}

	// A press in an outline bar: a group collapsed or expanded, or the outline shown to a level.
	function outlineEdit(hit: Extract<GridHit, { kind: "outline" }>): void {
		const { sheet } = grid.getSnapshot()

		edit(() => grid.command({ type: "axis.outline", sheet, axis: hit.axis, edit: hit.edit }))
	}

	// A move over data asks first (the app's question), and goes again with `replace` once agreed.
	function sendMove(command: SheetMoveCommand): void {
		edit(() =>
			grid.command(command, false).then(result => {
				if (result.ok) return

				if (result.refusal.reason === "occupied" && onConfirmReplace !== undefined) {
					onConfirmReplace(() => edit(() => grid.command({ ...command, replace: true })))

					return
				}

				grid.refuse(result.refusal, command)
			})
		)
	}

	// `commit`: the keys as the pointer let go (null: cancelled).
	function endCellDrag(commit: { copy: boolean; insert: boolean } | null): void {
		const drag = cellDragRef.current

		cellDragRef.current = null
		stopAutoscroll()
		releasePanGuard()
		renderer.setMovePreview(null)
		setCursor("")

		if (drag === null || commit === null) return

		const drop = dropAt(drag.source, drag.grab, drag.at, commit.insert ? (drag.spot ?? NO_SPOT) : null, drag.cell)

		if (sameDrop(drag.source, drop, commit.copy)) return

		const { sheet, selection: current } = grid.getSnapshot()

		sendMove(moveCommand(sheet, drag.source, drop, commit.copy, current.active))
	}

	// The keys pressed or let go while dragging change what the drop does, as Excel's pointer shows.
	function cellDragKeys(event: KeyboardEvent<HTMLDivElement>): boolean {
		const drag = cellDragRef.current

		if (drag === null) return false

		event.preventDefault()
		event.stopPropagation()

		if (event.type === "keydown" && event.key === "Escape") {
			endCellDrag(null)

			return true
		}

		const keys = dragKeys(event, onMac)

		if (keys.copy !== drag.copy || keys.insert !== drag.insert) {
			drag.copy = keys.copy
			drag.insert = keys.insert
			previewCellDrag(drag)
		}

		return true
	}

	// Where a drag begins: on the cell at `row` and `col`, with its pointer there.
	function dragStart(clientX: number, clientY: number, row: number, col: number): DragStart {
		const view = renderer.currentView()
		const local = renderer.local(clientX, clientY)

		if (view === null || local === null) return { rows: true, cols: true }

		return { rows: startsScrolled(view.rows, local.y, row), cols: startsScrolled(view.cols, renderer.layoutX(local.x), col) }
	}

	// The drag under way reaching `row` and `col` (null: where it is on that axis).
	function dragReach(row: number | null, col: number | null): void {
		if (row === null && col === null) return

		const drag = dragRef.current
		const fill = fillRef.current
		const handleDrag = handleDragRef.current
		const cellDrag = cellDragRef.current

		if (drag !== null) extendDrag(drag, row, col)
		else if (fill !== null) moveFill(fill, { row: row ?? fill.at.row, col: col ?? fill.at.col })
		else if (handleDrag !== null) moveStartHandle(handleDrag, { row: row ?? handleDrag.at.row, col: col ?? handleDrag.at.col })
		else if (cellDrag !== null) {
			cellDrag.at = { row: row ?? cellDrag.at.row, col: col ?? cellDrag.at.col }
			cellDrag.cell = cellOf(cellDrag.at)
			previewCellDrag(cellDrag)
		}
	}

	// How far past the scrolled part a drag's pointer at (x, y), as laid out, is; a header drag scrolls along its axis
	// alone.
	function dragPull(view: GridView, x: number, y: number, from: DragStart): { x: number; y: number } {
		const kind = dragRef.current?.kind

		return {
			x: kind === "rows" ? 0 : dragOvershoot(view.cols, x, from.cols),
			y: kind === "cols" ? 0 : dragOvershoot(view.rows, y, from.rows)
		}
	}

	// While a drag's pointer is past the scrolled part's edge, scroll towards it and extend to the cell at the edge.
	function autoscroll(view: GridView, x: number, y: number, from: DragStart): void {
		const pull = dragPull(view, x, y, from)

		if (pull.x === 0 && pull.y === 0) {
			stopAutoscroll()

			return
		}

		if (autoscrollRef.current !== null) {
			autoscrollRef.current.x = x
			autoscrollRef.current.y = y

			return
		}

		const tick = (): void => {
			const state = autoscrollRef.current
			const now = renderer.currentView()

			if (state === null || now === null) return

			const step = dragPull(now, state.x, state.y, from)

			if (step.x === 0 && step.y === 0) {
				autoscrollRef.current = null

				return
			}

			renderer.scrollBy(step.x * AUTOSCROLL_RATE, step.y * AUTOSCROLL_RATE)

			const edge = renderer.currentView()

			if (edge !== null) dragReach(dragEdge(edge.rows, state.y, from.rows), dragEdge(edge.cols, state.x, from.cols))

			state.frame = requestAnimationFrame(tick)
		}

		autoscrollRef.current = { frame: requestAnimationFrame(tick), x, y }
	}

	// A drag's pointer: what it is on, and the row and column the drag reaches there (null: none on that axis), the
	// grid scrolling towards one past its edge.
	function dragPoint(clientX: number, clientY: number, from: DragStart): { hit: GridHit | null; row: number | null; col: number | null } {
		const view = renderer.currentView()
		const local = renderer.local(clientX, clientY)
		const hit = renderer.hit(clientX, clientY, 0)
		let row = hit?.kind === "cell" || hit?.kind === "rowHeader" ? hit.row : null
		let col = hit?.kind === "cell" || hit?.kind === "colHeader" ? hit.col : null

		if (view !== null && local !== null) {
			const x = renderer.layoutX(local.x)

			autoscroll(view, x, local.y, from)
			row = dragEdge(view.rows, local.y, from.rows) ?? row
			col = dragEdge(view.cols, x, from.cols) ?? col
		}

		return { hit, row, col }
	}

	function startCellDrag(
		pointerId: number,
		source: SheetRange,
		at: GridPoint,
		pointer: { readonly x: number; readonly y: number },
		keys: { copy: boolean; insert: boolean }
	): void {
		// The cell grabbed is the block's own: a pointer just outside its outline grabs the cell inside it.
		const grab = {
			row: Math.max(source.startRow, Math.min(source.endRow, at.row)),
			col: Math.max(source.startCol, Math.min(source.endCol, at.col))
		}
		const drag: CellDrag = {
			pointerId,
			source,
			grab,
			from: dragStart(pointer.x, pointer.y, grab.row, grab.col),
			at: grab,
			cell: cellOf(grab),
			spot: null,
			copy: keys.copy,
			insert: keys.insert,
			drop: { to: { row: source.startRow, col: source.startCol }, insert: null }
		}

		cellDragRef.current = drag
		previewCellDrag(drag)
	}

	function moveCellDrag(drag: CellDrag, clientX: number, clientY: number, keys: { copy: boolean; insert: boolean }): void {
		const { hit, row, col } = dragPoint(clientX, clientY, drag.from)

		drag.copy = keys.copy
		drag.insert = keys.insert

		if (row !== null || col !== null) {
			drag.at = { row: row ?? drag.at.row, col: col ?? drag.at.col }
			drag.cell = cellOf(drag.at)
		}

		if (hit?.kind === "cell") {
			const box = renderer.laidCellBox({ row: hit.row, col: hit.col })
			const local = renderer.local(clientX, clientY)

			if (box !== null && local !== null) drag.spot = cellSpot(box, renderer.layoutX(local.x), local.y)
		}

		previewCellDrag(drag)
	}

	// --- The fill handle (fill.ts) ---

	// The extensions hear a pointer event in order; the first to take a "down" has it.
	function askPointer(pointer: SheetCellPointer): SheetCellPointerResult {
		for (const listener of parts.pointers) {
			const answer = listener(pointer)

			if (pointer.kind === "down" && answer !== undefined && answer !== false) return answer
		}

		return undefined
	}

	function cellDown(event: PointerEvent<HTMLDivElement>, { row, col }: GridPoint): SheetCellPointerResult {
		if (parts.pointers.length === 0) return undefined

		return askPointer({
			kind: "down",
			row,
			col,
			clientX: event.clientX,
			clientY: event.clientY,
			pointerType: event.pointerType,
			ctrlKey: event.ctrlKey,
			metaKey: event.metaKey,
			shiftKey: event.shiftKey,
			altKey: event.altKey,
			editing: grid.getSnapshot().editing !== null
		})
	}

	function hover(event: PointerEvent<HTMLDivElement>, hit: GridHit | null): void {
		if (parts.pointers.length === 0) return

		const last = hoverRef.current

		if (hit?.kind !== "cell") {
			if (last !== null) {
				hoverRef.current = null
				askPointer({ kind: "leave" })
			}

			return
		}

		if (last !== null && last.row === hit.row && last.col === hit.col) return

		const told = cellAt(hit.row, hit.col)

		hoverRef.current = { row: hit.row, col: hit.col, told }

		// Another cell of the same merge.
		if (last !== null && last.told.row === told.row && last.told.col === told.col) return

		askPointer({ kind: "hover", ...told, clientX: event.clientX, clientY: event.clientY })
	}

	function handlePointerLeave(): void {
		if (hoverRef.current === null) return

		hoverRef.current = null
		askPointer({ kind: "leave" })
	}

	// --- Touch (touch/gestures.ts) ---

	function cancelMenuTimer(): void {
		if (menuTimerRef.current !== null) clearTimeout(menuTimerRef.current)

		menuTimerRef.current = null
	}

	function endPress(): void {
		const press = pressRef.current

		if (press?.timer !== null && press?.timer !== undefined) clearTimeout(press.timer)

		pressRef.current = null

		if (cellDragRef.current === null) releasePanGuard()
	}

	// A press that is no finger's: the touch mode and its menu end.
	function leaveTouch(): void {
		cancelMenuTimer()
		lastTapRef.current = null

		if (touchModeRef.current) {
			touchModeRef.current = false
			placeStartHandle()
		}

		onTouchMenu?.(false)
	}

	// The selection a finger made or touched.
	function touched(): void {
		touchModeRef.current = true
		placeStartHandle()
	}

	// Opens the active cell's entry from a key or a control's press, and scrolls to the cell. Not every entry does: one the
	// app opens (its formula bar, as it takes focus) leaves the grid where it is.
	function openEntry(text: string | null, mode: GridEditing["mode"]): boolean {
		const opened = grid.startEditing(text, mode)

		if (opened) renderer.reveal(grid.getSnapshot().selection.active)

		return opened
	}

	// Opens the active cell's entry for a finger. The hidden input takes focus first, inside the press, so the soft
	// keyboard comes up however the entry's own field appears; the entry's field then takes focus from it, which
	// keeps the keyboard up.
	function editByTouch(): boolean {
		// Refused (and a locked cell's refusal said) without moving focus.
		if (!grid.canEdit()) return grid.startEditing(null, "edit")

		sinkRef.current?.focus({ preventScroll: true })

		let started = false

		flushSync(() => {
			started = openEntry(null, "edit")
		})

		if (!started) focusGrid()

		return started
	}

	// A held finger: the cell (or header) under it is selected unless the selection holds it, and the menu comes.
	function longPress(press: Press): void {
		press.timer = null

		if (pressRef.current !== press) return

		const hit = renderer.hit(press.x, press.y, 0)

		if (hit === null) return

		press.held = true
		lastTapRef.current = null

		if (hit.kind !== "cell" || !grid.getSnapshot().selection.ranges.some(range => inRange(range, hit.row, hit.col)))
			selectHit(hit, false, false)

		focusGrid()
		touched()
		onTouchMenu?.(true)

		// Held on the selection, the finger now drags it (cellDrag.ts): the browser is kept from panning until it lifts.
		const source = hit.kind === "cell" ? dragSource() : null
		const scroller = scrollerRef.current

		if (hit.kind === "cell" && source !== null && scroller !== null && !paintingRef.current && inRange(source, hit.row, hit.col)) {
			press.grab = { row: hit.row, col: hit.col }

			const block = (event: TouchEvent): void => {
				if (event.cancelable) event.preventDefault()
			}

			releasePanGuard()
			scroller.addEventListener("touchmove", block, { passive: false })
			panGuardRef.current = () => scroller.removeEventListener("touchmove", block)
		}
	}

	function touchDown(event: PointerEvent<HTMLDivElement>): void {
		endPress()
		cancelMenuTimer()

		// A finger landing beside one already down makes a pinch (the renderer zooms): neither is a tap or a long press.
		if (!event.isPrimary && renderer.fingersDown() > 0) return

		// A chartsheet has no cells: a finger only pans (an extension still hears its tap).
		if (grid.cellless()) {
			pressRef.current = {
				pointerId: event.pointerId,
				x: event.clientX,
				y: event.clientY,
				time: event.timeStamp,
				timer: null,
				held: false,
				grab: null
			}

			return
		}

		// Touch pans natively: what the press was is known when it ends (or, held, when it has been held long enough).
		const press: Press = {
			pointerId: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			time: event.timeStamp,
			timer: null,
			held: false,
			grab: null
		}

		press.timer = setTimeout(() => longPress(press), LONG_PRESS_MS)
		pressRef.current = press
	}

	// A tap (or a touch extension's press): a second tap on the cell edits it, a tap on the cell that is the selection
	// asks for the menu, any other selects.
	function touchTap(event: PointerEvent<HTMLDivElement>): void {
		const hit = renderer.hit(event.clientX, event.clientY, 0)
		const cell = hit?.kind === "cell" ? cellAt(hit.row, hit.col) : null
		// A tap is a touch's press: an extension may take it (a drag ends where it began).
		const tapTaken = cell !== null && (!painting || entryPressRef.current) ? cellDown(event, cell) : undefined

		if (tapTaken !== undefined && tapTaken !== false) {
			if (tapTaken !== true) tapTaken.end(true)

			return
		}

		if (hit === null || grid.cellless()) return

		const { sheet: shownSheet, editing: open } = grid.getSnapshot()

		// An entry pointing at this sheet from another ends, and its own is shown again, as for a mouse press.
		if (open !== null && open.sheet !== shownSheet) {
			lastTapRef.current = null
			focusGrid()

			return
		}

		if (cell === null) {
			lastTapRef.current = null
			focusGrid()

			const selected = selectHit(hit, false, false)

			touched()
			onTouchMenu?.(false)

			if (selected !== null) selectEnd()

			return
		}

		const tap: TouchTap = { x: event.clientX, y: event.clientY, time: event.timeStamp, cell }

		if (isDoubleTap(lastTapRef.current, tap)) {
			lastTapRef.current = null
			touched()

			if (onCellActivate?.(cell) !== true && grid.selectable(shownSheet, cell)) editByTouch()

			return
		}

		lastTapRef.current = tap

		if (isSoleCell(grid.getSnapshot().selection, cell, merges())) {
			focusGrid()
			touched()

			if (selectEnd()) return

			// Once a second tap is no longer coming.
			menuTimerRef.current = setTimeout(() => {
				menuTimerRef.current = null
				onTouchMenu?.(true)
			}, DOUBLE_TAP_MS)

			return
		}

		focusGrid()

		const selected = selectHit(hit, false, false)

		touched()
		onTouchMenu?.(false)

		if (selected !== null) selectEnd()
	}

	// --- The touch start handle: dragged, the selection runs from its end corner to the finger ---

	function handleStartDown(event: PointerEvent<HTMLDivElement>): void {
		const range = fillHandleShown(grid.getSnapshot().selection.ranges)

		if (event.button !== 0 || range === null) return

		entryPressRef.current = grid.getSnapshot().editing !== null
		jumpRef.current = null
		event.preventDefault()
		event.stopPropagation()

		if (event.nativeEvent.isTrusted) event.currentTarget.setPointerCapture(event.pointerId)

		cancelMenuTimer()
		onTouchMenu?.(false)
		focusGrid()
		handleDragRef.current = {
			pointerId: event.pointerId,
			range,
			from: dragStart(event.clientX, event.clientY, range.startRow, range.startCol),
			at: { row: range.startRow, col: range.startCol }
		}
		setHeldPhrase(selectionPhrase(grid.getSnapshot().selection, describeSelection))
	}

	function handleStartMove(event: PointerEvent<HTMLDivElement>): void {
		const drag = handleDragRef.current

		if (drag === null || drag.pointerId !== event.pointerId) return

		const { row, col } = dragPoint(event.clientX, event.clientY, drag.from)

		dragReach(row, col)
	}

	function handleStartEnd(event: PointerEvent<HTMLDivElement>, commit: boolean): void {
		if (handleDragRef.current?.pointerId !== event.pointerId) return

		handleDragRef.current = null
		setHeldPhrase(undefined)
		stopAutoscroll()
		placeStartHandle()

		if (commit && !selectEnd()) onTouchMenu?.(true)
	}

	// The press that opens the context menu: the right button, or Control+click with a Mac's mouse.
	function isSecondaryPress(event: PointerEvent<HTMLDivElement>): boolean {
		return event.button === 2 || (onMac && event.ctrlKey && event.pointerType === "mouse")
	}

	function handlePointerDown(event: PointerEvent<HTMLDivElement>): void {
		if (event.button !== 0 && event.button !== 2) return

		const secondary = isSecondaryPress(event)

		lastPointerRef.current = event.pointerType
		entryPressRef.current = grid.getSnapshot().editing !== null
		// A press goes on from the selection shown: one on its way, and the keys waiting for it, are dropped.
		jumpRef.current = null

		const hit = renderer.hit(event.clientX, event.clientY, EDGE_SLOP)

		if (hit === null) return

		if (hit.kind === "outline") {
			if (!secondary) {
				event.preventDefault()
				outlineEdit(hit)
			}

			return
		}

		if (event.pointerType === "touch") {
			touchDown(event)

			return
		}

		leaveTouch()

		// A right-click acts on the selection it lands in, or on the cell it lands on. On a header it acts on that whole
		// column (row) unless one selected already, as Excel selects it: a cell of it selected is not enough.
		if (secondary) {
			if (hit.kind === "corner" || grid.cellless()) return

			const ranges = grid.getSnapshot().selection.ranges
			const inside =
				hit.kind === "cell"
					? ranges.some(range => inRange(range, hit.row, hit.col))
					: ranges.some(range =>
							holdsWhole(range, hit.kind === "colHeader" ? "cols" : "rows", hit.kind === "colHeader" ? hit.col : hit.row)
						)

			if (!inside) selectHit(hit, false, false)

			return
		}

		if ((hit.kind === "colHeader" || hit.kind === "rowHeader") && hit.edge !== null && canResize()) {
			focusGrid()
			startResize(event, hit.kind === "colHeader" ? "cols" : "rows", hit.edge)

			return
		}

		// An extension's press: nothing is selected, and an open entry keeps focus.
		const cell = hit.kind === "cell" ? cellAt(hit.row, hit.col) : null
		const taken = cell !== null && (!painting || entryPressRef.current) ? cellDown(event, cell) : undefined

		if (cell !== null && taken !== undefined && taken !== false) {
			event.preventDefault()

			if (taken !== true) {
				takenRef.current = { pointerId: event.pointerId, drag: taken, pressed: cell, at: cell }
				event.currentTarget.setPointerCapture(event.pointerId)
			}

			return
		}

		// A press on the selection's border drags it (cellDrag.ts), whatever the keys: they say what the drop does.
		const border = hit.kind === "cell" && !painting ? borderUnder(event.clientX, event.clientY) : null

		if (hit.kind === "cell" && border !== null) {
			event.preventDefault()
			focusGrid()
			startCellDrag(
				event.pointerId,
				border,
				{ row: hit.row, col: hit.col },
				{ x: event.clientX, y: event.clientY },
				dragKeys(event, onMac)
			)
			event.currentTarget.setPointerCapture(event.pointerId)

			return
		}

		const { sheet: shownSheet, editing: open } = grid.getSnapshot()

		focusGrid()

		// An entry pointing at another sheet that this press does not point with ends, and its own sheet is shown
		// again: nothing is selected there from a press on this one.
		if (open !== null && open.sheet !== shownSheet) return

		// A chartsheet has no cells to select.
		if (grid.cellless()) return

		const add = event.ctrlKey || event.metaKey
		const { anchor } = grid.getSnapshot().selection
		const kind = selectHit(hit, event.shiftKey, add)

		// Select-all is made on the press: nothing is dragged.
		if (kind === "all") selectEnd()
		else if (kind !== null) {
			const at = {
				row: hit.kind === "cell" || hit.kind === "rowHeader" ? hit.row : 0,
				col: hit.kind === "cell" || hit.kind === "colHeader" ? hit.col : 0
			}
			dragRef.current = {
				pointerId: event.pointerId,
				kind,
				anchor: event.shiftKey ? anchor : grid.getSnapshot().selection.anchor,
				from: dragStart(event.clientX, event.clientY, at.row, at.col),
				at
			}
			setHeldPhrase(selectionPhrase(grid.getSnapshot().selection, describeSelection))
			event.currentTarget.setPointerCapture(event.pointerId)
		}
	}

	function handlePointerMove(event: PointerEvent<HTMLDivElement>): void {
		const press = pressRef.current

		// A finger that moves pans: no long press. One that moves after its long press on the selection drags it.
		if (press !== null && press.pointerId === event.pointerId && !stillPressed(press, event.clientX, event.clientY)) {
			if (press.timer !== null) clearTimeout(press.timer)

			press.timer = null

			const source = press.grab === null || cellDragRef.current !== null ? null : dragSource()

			if (source !== null && press.grab !== null) {
				onTouchMenu?.(false)
				startCellDrag(event.pointerId, source, press.grab, press, { copy: false, insert: false })
				event.currentTarget.setPointerCapture(event.pointerId)
			}

			press.grab = null
		}

		const cellDrag = cellDragRef.current

		if (cellDrag !== null && cellDrag.pointerId === event.pointerId) {
			// A finger has no keys: it moves.
			moveCellDrag(
				cellDrag,
				event.clientX,
				event.clientY,
				event.pointerType === "touch" ? { copy: false, insert: false } : dragKeys(event, onMac)
			)

			return
		}

		const resize = resizeRef.current

		if (resize !== null && resize.pointerId === event.pointerId) {
			moveResize(resize, event)

			return
		}

		const taken = takenRef.current

		if (taken !== null && taken.pointerId === event.pointerId) {
			const hit = renderer.hit(event.clientX, event.clientY, 0)
			const point = hit?.kind === "cell" ? focusAt(taken.pressed, { row: hit.row, col: hit.col }) : null

			if (point !== null && (point.row !== taken.at.row || point.col !== taken.at.col)) {
				taken.at = point
				taken.drag.move(point)
			}

			return
		}

		const drag = dragRef.current

		if (drag === null || drag.pointerId !== event.pointerId) {
			if (event.pointerType !== "touch" && event.buttons === 0) {
				const hit = renderer.hit(event.clientX, event.clientY, EDGE_SLOP)

				hoverCursor(hit, event.clientX, event.clientY)
				hover(event, hit)
			}

			return
		}

		const { row, col } = dragPoint(event.clientX, event.clientY, drag.from)

		dragReach(row, col)
	}

	function hoverCursor(hit: GridHit | null, clientX: number, clientY: number): void {
		setCursor(
			hit?.kind === "colHeader" && hit.edge !== null && canResize()
				? "col-resize"
				: hit?.kind === "rowHeader" && hit.edge !== null && canResize()
					? "row-resize"
					: hit?.kind === "cell" && !painting && borderUnder(clientX, clientY) !== null
						? "move"
						: ""
		)
	}

	function handlePointerUp(event: PointerEvent<HTMLDivElement>): void {
		const resize = resizeRef.current

		if (resize !== null && resize.pointerId === event.pointerId) {
			endResize(event)

			return
		}

		const taken = takenRef.current

		if (taken !== null && taken.pointerId === event.pointerId) {
			takenRef.current = null
			taken.drag.end(true)

			return
		}

		// The keys as the pointer lets go decide, as in Excel (let go of Ctrl first, and the block moves).
		if (cellDragRef.current?.pointerId === event.pointerId) {
			if (pressRef.current?.pointerId === event.pointerId) endPress()

			endCellDrag(event.pointerType === "touch" ? { copy: false, insert: false } : dragKeys(event, onMac))

			return
		}

		const press = pressRef.current

		if (press !== null && press.pointerId === event.pointerId) {
			endPress()

			if (!press.held && isTap(press, event.clientX, event.clientY, event.timeStamp)) touchTap(event)

			return
		}

		if (dragRef.current?.pointerId === event.pointerId) {
			dragRef.current = null
			setHeldPhrase(undefined)
			stopAutoscroll()
			selectEnd()
		}
	}

	function handlePointerCancel(event: PointerEvent<HTMLDivElement>): void {
		const taken = takenRef.current

		if (taken !== null && taken.pointerId === event.pointerId) {
			takenRef.current = null
			taken.drag.end(false)
		}

		if (resizeRef.current?.pointerId === event.pointerId) endResize(null)
		if (cellDragRef.current?.pointerId === event.pointerId) endCellDrag(null)
		if (pressRef.current?.pointerId === event.pointerId) endPress()
		if (dragRef.current?.pointerId === event.pointerId) {
			dragRef.current = null
			setHeldPhrase(undefined)
			stopAutoscroll()
		}
	}

	function handleDoubleClick(event: MouseEvent<HTMLDivElement>): void {
		// A finger's double tap is the touch code's (a browser may send a dblclick for it too).
		if (lastPointerRef.current === "touch") return

		const hit = renderer.hit(event.clientX, event.clientY, EDGE_SLOP)

		if (hit === null) return

		if ((hit.kind === "colHeader" || hit.kind === "rowHeader") && hit.edge !== null) {
			autofit(hit.kind === "colHeader" ? "cols" : "rows", hit.edge)

			return
		}

		if (hit.kind !== "cell" || grid.cellless()) return

		const point = cellAt(hit.row, hit.col)

		if (onCellActivate?.(point) === true) return

		// The active cell's, which a press on the selection's border just outside it left as it was; none from a cell
		// protection keeps from being selected.
		if (grid.selectable(grid.getSnapshot().sheet, point)) grid.startEditing(null, "edit")
	}

	// --- Keys ---

	// Applies a selection the session answers with, unless the user moved it or opened an entry meanwhile (one that
	// `keepsActive` still goes under an entry opened in the active cell: Ctrl+Enter fills it). `ask` and `land` go on from
	// the selection given. The keys pressed until then wait (holdKey), and are pressed on what it selects.
	async function jump<T>(
		ask: (sheet: SheetId, current: GridSelection) => Promise<T>,
		keepsActive: boolean,
		land: (to: T, sheet: SheetId, current: GridSelection) => void
	): Promise<void> {
		const { sheet } = grid.getSnapshot()
		const own: Jump = { sheet, moves: grid.selectionMoves(), keepsActive, keys: [] }
		let asked: GridSelection
		let move: () => void

		jumpRef.current = own

		do {
			const current = grid.getSnapshot().selection

			asked = current
			move = await ask(sheet, current).then(
				to => () => land(to, sheet, current),
				() => () => undefined
			)

			if (jumpUnderWay(jumpRef, grid) !== own) return

			// The answer to an earlier command (a paste) may have brought another selection: asked again from there.
		} while (grid.getSnapshot().selection !== asked)

		const entered = grid.getSnapshot().editing !== null

		jumpRef.current = null

		if (entered && !keepsActive) return

		// Rendered before the keys act: the app's shortcuts read the selection from their last render.
		flushSync(move)

		if (entered) return

		for (const [at, held] of own.keys.entries()) {
			const next = jumpRef.current as Jump | null

			// One of the keys jumped again: the others wait for that answer.
			if (next !== null) {
				next.keys.push(...own.keys.slice(at))

				return
			}

			if (!pressHeld(held)) return
		}
	}

	// Whether a key waits for the selection on its way: any that acts on the selection.
	function holdKey(event: KeyboardEvent<HTMLDivElement>): boolean {
		const waiting = jumpUnderWay(jumpRef, grid)

		if (waiting === null) return false

		// An input method's key cannot wait, as it composes in the entry its default finds open: it goes in the cell that is
		// active now, which the answer must then not leave.
		if (isImeKeydown(event.nativeEvent) || event.key === "Dead") {
			if (!waiting.keepsActive || waiting.keys.length > 0) jumpRef.current = null

			return false
		}

		const shortcut = shortcutOf(event, onMac, bindings)

		if (shortcut !== null && UNHELD_SHORTCUTS.has(shortcut)) return false

		if (event.key === "Escape") {
			if (waiting.keys.length === 0) return false

			waiting.keys.length = 0
		} else if (!HELD_KEYS.has(event.key) && !isTypedCharacter(event) && shortcut === null) return false
		else if (waiting.keys.length < MAX_HELD_KEYS)
			waiting.keys.push({
				key: event.key,
				code: event.code,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
				shiftKey: event.shiftKey,
				altKey: event.altKey,
				modifierAltGraph: event.getModifierState("AltGraph")
			})

		event.preventDefault()
		event.stopPropagation()

		return true
	}

	// Presses a key that waited: on the entry one before it opened, else on the grid. A script's key has no default, so
	// what the entry leaves to the browser (typing, Backspace) is done here. False when the keys after it may not be
	// the cells'.
	function pressHeld(held: KeyboardEventInit | HeldClipboard): boolean {
		const editor = rootRef.current?.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") ?? null

		if ("clipboard" in held) {
			if (editor === null) {
				const clipboardData = new DataTransfer()
				const event = new ClipboardEvent(held.clipboard, { bubbles: true, cancelable: true })

				clipboardData.setData("text/plain", held.text)
				clipboardData.setData("text/html", held.html)
				// Not the constructor's: Firefox leaves out the data it is given.
				Object.defineProperty(event, "clipboardData", { value: clipboardData })
				scrollerRef.current?.dispatchEvent(event)
			} else if (held.clipboard === "paste") {
				editor.setRangeText(held.text, editor.selectionStart, editor.selectionEnd, "end")
				flushSync(() => grid.setEditText(editor.value))
			}

			return true
		}

		const event = new KeyboardEvent("keydown", { ...held, bubbles: true, cancelable: true })

		flushSync(() => {
			;(editor ?? scrollerRef.current)?.dispatchEvent(event)
		})

		if (editor === null) {
			const shortcut = event.defaultPrevented ? shortcutOf(event, onMac, bindings) : null

			return shortcut === null || IN_PLACE_SHORTCUTS.has(shortcut) || !(APP_SHORTCUTS.has(shortcut) || ASKING_SHORTCUTS.has(shortcut))
		}

		if (event.defaultPrevented) return true

		const { selectionStart: start, selectionEnd: end } = editor

		if (isTypedCharacter(event)) editor.setRangeText(event.key, start, end, "end")
		else if (event.key === "Backspace") {
			const before = [...editor.value.slice(0, start)]

			editor.setRangeText("", start === end ? start - (before.at(-1)?.length ?? 0) : start, end, "end")
		} else return true

		flushSync(() => grid.setEditText(editor.value))

		return true
	}

	function navigate(direction: "up" | "down" | "left" | "right", extend: boolean): void {
		void jump(
			async (sheet, current) => {
				const move = extend
					? extendFrom(current, direction)
					: {
							from: cellAt(current.active.row, current.active.col),
							extend: (_: GridSelection, point: GridPoint, merged: readonly SheetRange[]) => cellSelection(point, merged)
						}

				if (move === null) return null

				const { row, col } = await grid.session.query("navigate", { sheet, ...move.from, direction, to: "dataEdge" })

				return { point: { row, col }, extend: move.extend }
			},
			extend,
			(to, _, current) => {
				if (to !== null) select(to.extend(current, to.point, merges()), to.point)
			}
		)
	}

	function clearContents(): void {
		const { sheet, selection: current } = grid.getSnapshot()
		const command: SheetCommand = { type: "cells.clear", sheet, ranges: current.ranges, what: "contents" }

		if (!grid.canEdit()) {
			grid.refuseLocked(() => command)

			return
		}

		void grid.intent()
		settled(grid.command(command))
	}

	// --- Filling from the handle (fill.ts) ---

	function endFill(commit: { readonly alternate: boolean } | null): void {
		const fill = fillRef.current

		fillRef.current = null
		stopAutoscroll()
		renderer.setFillPreview(null)

		if (fill === null || commit === null || sameRange(fill.target, fill.source)) {
			placeHandle()

			return
		}

		const { sheet } = grid.getSnapshot()
		const target = fill.target
		const left = fillLeft(fill.source, target)

		select(
			{
				active: { row: fill.source.startRow, col: fill.source.startCol },
				anchor: { row: target.startRow, col: target.startCol },
				focus: { row: target.endRow, col: target.endCol },
				ranges: [target]
			},
			null
		)
		edit(() =>
			left === null
				? grid.command({ type: "fill.auto", sheet, source: fill.source, target, mode: commit.alternate ? "alternate" : "auto" })
				: grid.command({ type: "cells.clear", sheet, ranges: [left], what: "contents" })
		)
	}

	function handleFillDown(event: PointerEvent<HTMLDivElement>): void {
		const source = fillHandleShown(grid.getSnapshot().selection.ranges)

		if (event.button !== 0 || isSecondaryPress(event) || source === null || !grid.canEdit() || painting) return

		event.preventDefault()
		event.stopPropagation()

		// The handle follows its pointer off itself; a script's pointer (no device behind it) has nothing to capture.
		if (event.nativeEvent.isTrusted) event.currentTarget.setPointerCapture(event.pointerId)

		jumpRef.current = null
		focusGrid()
		fillRef.current = {
			pointerId: event.pointerId,
			source,
			from: dragStart(event.clientX, event.clientY, source.endRow, source.endCol),
			target: source,
			at: { row: source.endRow, col: source.endCol }
		}
	}

	function handleFillMove(event: PointerEvent<HTMLDivElement>): void {
		const fill = fillRef.current

		if (fill === null || fill.pointerId !== event.pointerId) return

		const { row, col } = dragPoint(event.clientX, event.clientY, fill.from)

		dragReach(row, col)
	}

	function handleFillUp(event: PointerEvent<HTMLDivElement>): void {
		if (fillRef.current?.pointerId !== event.pointerId) return

		// Ctrl (Option on a Mac) swaps a copy and a series, as Excel's fill handle does.
		endFill({ alternate: event.ctrlKey || (onMac && event.altKey) })
	}

	function handleFillCancel(event: PointerEvent<HTMLDivElement>): void {
		if (fillRef.current?.pointerId === event.pointerId) endFill(null)
	}

	// Fills down as far as the data beside the selection runs.
	function handleFillDoubleClick(event: MouseEvent<HTMLDivElement>): void {
		event.stopPropagation()

		const { sheet, selection: current } = grid.getSnapshot()
		const source = fillHandleShown(current.ranges)
		const axes = grid.axes(sheet)

		if (source === null || axes === null || !grid.canEdit()) return

		fillDownTo(grid.session, sheet, source, axes.rows).then(
			last => {
				const now = grid.getSnapshot()

				if (last === null || now.selection !== current || now.editing !== null) return

				const target = { ...source, endRow: last }

				select(
					{
						...current,
						anchor: { row: source.startRow, col: source.startCol },
						focus: { row: last, col: source.endCol },
						ranges: [target]
					},
					null
				)
				edit(() => grid.command({ type: "fill.auto", sheet, source, target, mode: "auto" }))
			},
			() => undefined
		)
	}

	// On or off as the active cell is, as a toolbar button toggles it.
	function toggleFormat(format: "bold" | "italic" | "underline" | "strike"): void {
		const { sheet, selection: current } = grid.getSnapshot()
		const { row, col } = current.active
		const apply = (style: number): void => {
			const look = grid.style(style)
			const on = format === "underline" ? look.underline !== undefined : look[format] === true
			const patch: SheetFormatPatch = format === "underline" ? { underline: on ? null : "single" } : { [format]: !on }

			edit(() => grid.command({ type: "format.apply", sheet, ranges: current.ranges, patch }))
		}
		const held = grid.entry(sheet, row, col)

		if (held !== null || grid.tileHeld(sheet, row, col)) apply(held === null ? 0 : (held.tile.styles[held.entry] ?? 0))
		else
			grid.session.query("cell", { sheet, row, col }).then(
				detail => apply(detail.style),
				() => undefined
			)
	}

	// Ctrl+A: the data region round the active cell, then (pressed again, or with no data round it) the whole sheet.
	function selectRegion(whole: boolean): void {
		void jump(
			(sheet, current) => grid.session.query("dataRegion", { sheet, row: current.active.row, col: current.active.col }),
			true,
			(region, sheet, current) => {
				const last = current.ranges[current.ranges.length - 1]
				const alone =
					region.startRow === region.endRow &&
					region.startCol === region.endCol &&
					grid.entry(sheet, region.startRow, region.startCol) === null
				const same = last !== undefined && current.ranges.length === 1 && sameRange(last, region)
				const range = whole && (alone || same) ? WHOLE_SHEET : region

				select(
					{
						active: current.active,
						anchor: { row: range.startRow, col: range.startCol },
						focus: { row: range.endRow, col: range.endCol },
						ranges: [range]
					},
					null
				)
			}
		)
	}

	// Ctrl+' and Ctrl+Shift+": an entry starts from the cell above's formula (as typed there) or its value.
	function fromAbove(value: boolean): void {
		const { sheet, selection: current } = grid.getSnapshot()
		const { row, col } = cellAt(current.active.row, current.active.col)

		if (row === 0 || !grid.canEdit()) return

		const held = grid.entry(sheet, row - 1, col)

		if (held !== null || grid.tileHeld(sheet, row - 1, col)) {
			const text = held === null ? "" : value ? entryText(held.tile, held.entry) : entryInput(held.tile, held.entry)

			openEntry(text, "edit")

			return
		}

		grid.session.query("cell", { sheet, row: row - 1, col }).then(
			detail => {
				const now = grid.getSnapshot()

				if (now.selection === current && now.editing === null) openEntry(detail.input, "edit")
			},
			() => undefined
		)
	}

	function switchSheet(step: 1 | -1): void {
		const { sheets, sheet } = grid.getSnapshot()
		const shown = sheets.filter(entry => entry.state === "visible")
		const target = shown[shown.findIndex(entry => entry.id === sheet) + step]

		if (target !== undefined) void grid.showSheet(target.id)
	}

	// Rows or columns inserted or deleted when whole ones are selected; cells alone are the app's (a dialog asks how,
	// as the app was handed the shortcut first). The key is taken either way: the page never zooms on it.
	// Several ranges: each one's (Ctrl+click), in one step; whole rows with whole columns are refused, as Excel does.
	function insertOrDelete(type: "axis.insert" | "axis.delete"): void {
		const { sheet, selection: current } = grid.getSnapshot()
		const axis = wholeAxis(current)

		if (axis === null) return

		if (axis === "mixed") {
			if (grid.canChange())
				grid.refuse({ reason: "multipleSelection", detail: "mixed" }, axisMove(type, sheet, "rows", current.ranges))

			return
		}

		edit(() => grid.command(axisMove(type, sheet, axis, current.ranges)))
	}

	// A shortcut the grid performs itself: false for the app's.
	function runShortcut(shortcut: SheetShortcut): boolean {
		const { sheet, selection: current, state } = grid.getSnapshot()
		const merges_ = merges()
		const range = current.ranges[current.ranges.length - 1] as SheetRange
		const earlier = current.ranges.length > 1 ? { ...current, ranges: current.ranges.slice(0, -1) } : null
		const numFmt = numberFormats?.[shortcut] ?? SHORTCUT_FORMATS[shortcut]
		// A text file holds no formats.
		const formats = !TEXT_KINDS.has(grid.kind)

		if (FORMAT_SHORTCUTS.has(shortcut) && !formats) return true

		if (numFmt !== undefined) {
			edit(() => grid.command({ type: "format.apply", sheet, ranges: current.ranges, patch: { numFmt } }))

			return true
		}

		switch (shortcut) {
			// Nothing to undo while the workbook takes no change: the key keeps its default.
			case "undo":
			case "redo":
				if (!grid.canChange()) return false

				settled(shortcut === "undo" ? grid.undo() : grid.redo())

				return true
			case "fillDown":
			case "fillRight":
			case "fillUp":
			case "fillLeft": {
				const direction: FillDirection = FILL_DIRECTIONS[shortcut]

				edit(() => grid.command({ type: "fill.copy", sheet, ranges: current.ranges, direction }))

				return true
			}
			case "repeat":
				edit(() => grid.repeat(current))

				return true
			case "redoOrRepeat":
				edit(() => (state.canRedo ? grid.redo() : grid.repeat(current)))

				return true
			case "insertDate":
			case "insertTime":
				openEntry(shortcut === "insertDate" ? dateEntry(new Date()) : timeEntry(new Date()), "enter")

				return true
			case "selectColumns":
				select(axisSelection("cols", range.startCol, range.endCol, current.active, earlier), null)

				return true
			case "selectRows":
				select(axisSelection("rows", range.startRow, range.endRow, current.active, earlier), null)

				return true
			case "selectAll":
			case "selectRegion":
				selectRegion(shortcut === "selectAll")

				return true
			case "collapseSelection":
				select(cellSelection(current.active, merges_), current.active)

				return true
			case "nextCorner": {
				const corners: GridPoint[] = [
					{ row: range.startRow, col: range.startCol },
					{ row: range.startRow, col: range.endCol },
					{ row: range.endRow, col: range.endCol },
					{ row: range.endRow, col: range.startCol }
				]
				const at = corners.findIndex(corner => corner.row === current.active.row && corner.col === current.active.col)
				const next = corners[(at + 1) % corners.length] as GridPoint

				select({ ...current, active: next }, next)

				return true
			}
			case "revealActive":
				renderer.reveal(current.active)

				return true
			case "screenLeft":
			case "screenRight": {
				const { layout } = grid.getSnapshot()
				const axes = grid.axes(sheet)

				if (layout === null || axes === null) return true

				const { row, col } = current.active
				const steps = pageStep(renderer.currentView()?.cols, 8)
				const point = { row, col: screenCol(axes.cols, layout, col, steps, shortcut === "screenLeft" ? -1 : 1) }

				if (grid.choose(cellSelection(point, merges_))) renderer.page(current.active, point)

				return true
			}
			case "nextSheet":
			case "previousSheet":
				switchSheet(shortcut === "nextSheet" ? 1 : -1)

				return true
			case "formulaFromAbove":
			case "valueFromAbove":
				fromAbove(shortcut === "valueFromAbove")

				return true
			case "showFormulas":
				grid.setShowFormulas(!grid.getSnapshot().showFormulas)

				return true
			case "calculateNow":
			case "calculateSheet":
				if (!formats) return false

				edit(() => grid.command({ type: "calc.now", ...(shortcut === "calculateSheet" && { sheet }) }))

				return true
			case "insertCells":
			case "deleteCells":
				insertOrDelete(shortcut === "insertCells" ? "axis.insert" : "axis.delete")

				return true
			case "groupOutline":
			case "ungroupOutline":
				if (!formats) return false

				edit(() => grid.command(outlineCommand(shortcut === "groupOutline" ? "group" : "ungroup", sheet, current.ranges)))

				return true
			case "bold":
			case "italic":
			case "underline":
				toggleFormat(shortcut)

				return true
			case "strikethrough":
				toggleFormat("strike")

				return true
			default:
				return false
		}
	}

	// Ctrl+Home on a sheet with frozen panes goes to the first cell under and right of them, as Excel does.
	function frozenHome(event: KeyboardEvent<HTMLDivElement>): boolean {
		const pane = grid.getSnapshot().layout?.pane ?? null

		if (event.key !== "Home" || !(event.ctrlKey || event.metaKey) || event.altKey || pane === null || pane.rows + pane.cols === 0)
			return false

		const current = grid.getSnapshot().selection
		const point = { row: pane.rows > 0 ? pane.firstRow + pane.rows : 0, col: pane.cols > 0 ? pane.firstCol + pane.cols : 0 }

		select(event.shiftKey ? extendAround(current, point, merges()) : cellSelection(point, merges()), point)

		return true
	}

	// The rows Page Up and Page Down move by.
	function pageRows(): number {
		return pageStep(renderer.currentView()?.rows, 20)
	}

	// On a protected sheet a move passes over the cells it may not select, as Tab goes from one unlocked cell to the next
	// in Excel: where the first step of `key` goes on to; null with none that way.
	function passUnselectable(key: GridKey, first: SelectMove, sheet: SheetId, axes: GridAxes, layout: SheetLayout): SelectMove | null {
		const rows = pageRows()
		let landed = first

		for (let step = 0; step < MAX_PROTECTED_STEPS && !grid.selectable(sheet, landed.selection.active); step++) {
			const next = keyMove(key, landed.selection, axes, layout, grid.merges(layout), rows)
			const { row, col } = landed.selection.active

			if (next?.kind !== "select" || (next.selection.active.row === row && next.selection.active.col === col)) return null

			landed = next
		}

		return grid.selectable(sheet, landed.selection.active) ? landed : null
	}

	function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		if (event.target !== event.currentTarget) return

		// A key is no finger's: a selection it makes shows no touch handle, and the menu goes.
		if (touchModeRef.current || menuTimerRef.current !== null) leaveTouch()
		if (cellDragKeys(event)) return
		if (holdKey(event)) return
		if (onKey?.(event) === true) return

		if (resizeRef.current !== null || fillRef.current !== null) {
			if (event.key === "Escape") {
				event.preventDefault()
				event.stopPropagation()

				if (resizeRef.current !== null) endResize(null)
				else endFill(null)
			}

			return
		}

		// Esc takes the copy's moving border away (and cancels a cut), as in Excel; with none showing it is the app's.
		if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && grid.cancelClip()) {
			event.preventDefault()
			event.stopPropagation()

			return
		}

		// An input method's key, or a dead key, is no shortcut: an empty entry opens and takes focus before the key's
		// default runs, so what it composes lands in the entry. A chartsheet has no cell to enter.
		if (isImeKeydown(event.nativeEvent) || event.key === "Dead") {
			if (!cellless)
				flushSync(() => {
					openEntry("", "enter")
				})

			return
		}

		const shortcut = shortcutOf(event, onMac, bindings)

		// A chartsheet's keys move to nothing, enter nothing and select nothing; Ctrl+Y redoes, never repeats on cells.
		if (cellless && shortcut === "redoOrRepeat") {
			event.preventDefault()

			if (grid.getSnapshot().state.canRedo) edit(() => grid.redo())

			return
		}

		if (cellless && shortcut !== null && !CELLLESS_SHORTCUTS.has(shortcut)) return

		if (shortcut !== null) {
			if (onShortcut?.(shortcut) === true || (!APP_SHORTCUTS.has(shortcut) && runShortcut(shortcut))) {
				event.preventDefault()

				return
			}

			// An app shortcut nobody took: the key keeps its default.
			if (APP_SHORTCUTS.has(shortcut)) return
		}

		if (!cellless && frozenHome(event)) {
			event.preventDefault()

			return
		}

		if (cellless) return

		const { sheet, layout: current, selection: currentSelection } = grid.getSnapshot()
		const axes = grid.axes(sheet)

		if (current !== null && axes !== null) {
			const tabOrigin = grid.tabOrigin()
			const move = keyMove(event, currentSelection, axes, current, grid.merges(current), pageRows(), tabOrigin)

			// A move is the grid's alone: Mod+Shift+Arrow selects to the edge, and must not also reach the page's own keys
			// (the audio player's skip).
			if (move !== null) {
				event.preventDefault()
				event.stopPropagation()

				if (move.kind === "navigate") {
					navigate(move.direction, move.extend)

					return
				}

				const landed = passUnselectable(event, move, sheet, axes, current)

				if (landed === null || landed.selection === currentSelection) return

				// Page Up and Page Down scroll a screen with the cell they move.
				if (event.key === "PageDown" || event.key === "PageUp") {
					if (grid.choose(landed.selection))
						renderer.page(event.shiftKey ? movingEnd(currentSelection) : currentSelection.active, landed.reveal)
				} else {
					const { row, col } = currentSelection.active

					select(landed.selection, landed.reveal, event.key === "Tab" ? cellAt(row, col) : undefined)
				}

				return
			}
		}

		if (event.key === "F2") {
			event.preventDefault()
			openEntry(null, "edit")

			return
		}

		// A Mac keyboard's delete key sends Backspace: Excel for Mac clears the selection on it.
		if (
			event.key === "Delete" ||
			(event.key === "Backspace" && onMac && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey)
		) {
			event.preventDefault()
			clearContents()

			return
		}

		// Backspace empties the active cell into a new entry, as Excel does.
		if (event.key === "Backspace") {
			event.preventDefault()
			openEntry("", "enter")

			return
		}

		// A character starts an entry that replaces the cell; on a locked cell the model reports the refusal.
		if (isTypedCharacter(event) && openEntry(event.key, "enter")) event.preventDefault()
	}

	// --- Editor ---

	function commitTo(next: GridSelection | null, tabFrom?: GridPoint, array?: SheetRange): void {
		void grid.commitEditing(next, tabFrom, array)
		focusGrid()

		if (next !== null) renderer.reveal(next.active)
	}

	function handleEditorKey(event: KeyboardEvent<HTMLTextAreaElement>): void {
		if (onEditorKey?.(event) === true || isImeKeydown(event.nativeEvent)) return

		const { sheet: shownSheet, editing: open } = grid.getSnapshot()
		const shortcut = shortcutOf(event, onMac, bindings)

		// Go To (F5, Ctrl+G) is the grid's, not the browser's: F5 would reload the page under the entry.
		if (shortcut === "goTo") {
			event.preventDefault()

			return
		}

		// Save is the app's, which commits the entry first; taken, the browser's Save Page As stays away from the entry.
		if (shortcut === "save") {
			if (onShortcut?.(shortcut) === true) event.preventDefault()

			return
		}

		// A formula's entry moves through the sheets to point at their cells, as Excel's Ctrl+Page Down does.
		if ((shortcut === "nextSheet" || shortcut === "previousSheet") && grid.formulaOpen()) {
			event.preventDefault()
			switchSheet(shortcut === "nextSheet" ? 1 : -1)

			return
		}

		// A key that ends an entry pointing at another sheet acts on the entry's own sheet, shown again first.
		if (
			open !== null &&
			open.sheet !== shownSheet &&
			(event.key === "Enter" ||
				event.key === "Tab" ||
				(event.key.startsWith("Arrow") &&
					open.mode === "enter" &&
					!event.shiftKey &&
					!event.ctrlKey &&
					!event.metaKey &&
					!event.altKey))
		)
			grid.setSheet(open.sheet, true)

		const { sheet, layout: current, selection: currentSelection, editing: entry } = grid.getSnapshot()
		const axes = grid.axes(sheet)

		if (entry === null || current === null || axes === null) return

		const mergeList = grid.merges(current)

		if (shortcut === "insertDate" || shortcut === "insertTime") {
			// Today's date or the time, typed at the caret.
			event.preventDefault()

			const input = event.currentTarget

			input.setRangeText(
				shortcut === "insertDate" ? dateEntry(new Date()) : timeEntry(new Date()),
				input.selectionStart,
				input.selectionEnd,
				"end"
			)
			grid.setEditText(input.value)

			return
		}

		// F4 in a formula: the reference at the caret cycles through absolute and relative.
		if (shortcut === "repeat" && entry.text.startsWith("=")) {
			const input = event.currentTarget
			const cycled = cycleReference(entry.text.slice(1), (input.selectionEnd ?? input.value.length) - 1)

			if (cycled !== null) {
				event.preventDefault()
				input.value = `=${cycled.formula}`
				input.setSelectionRange(cycled.end + 1, cycled.end + 1)
				grid.setEditText(input.value)
			}

			return
		}

		if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
			event.preventDefault()
			fillSelection()

			return
		}

		// Ctrl+Shift+Enter (Cmd+Shift+Return): Excel's array entry, which keeps the selection where it is. A formula is
		// entered as one array formula over the range holding the active cell; anything else commits as Enter would.
		if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey && event.shiftKey) {
			event.preventDefault()

			if (entry.text.startsWith("=")) arraySelection(currentSelection)
			else commitTo(null)

			return
		}

		if (event.key === "Enter" && event.altKey) {
			// A line break in the entry.
			event.preventDefault()

			const input = event.currentTarget

			input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end")
			grid.setEditText(input.value)

			return
		}

		if (event.key === "Enter" || event.key === "Tab") {
			event.preventDefault()

			const step = { key: event.key, shiftKey: event.shiftKey, ctrlKey: false, metaKey: false, altKey: false }
			const move = keyMove(step, currentSelection, axes, current, mergeList, 1, grid.tabOrigin())
			const landed = move?.kind === "select" ? passUnselectable(step, move, sheet, axes, current) : null

			commitTo(landed?.selection ?? null, event.key === "Tab" ? { row: entry.row, col: entry.col } : undefined)

			return
		}

		if (event.key === "Escape") {
			event.preventDefault()
			event.stopPropagation()
			grid.cancelEditing()
			focusGrid()

			return
		}

		if (event.key === "F2") {
			event.preventDefault()
			grid.setEditMode(entry.mode === "enter" ? "edit" : "enter")

			return
		}

		const direction = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" }[event.key] as
			| "up"
			| "down"
			| "left"
			| "right"
			| undefined

		// Enter mode: an arrow commits and moves, as Excel does.
		if (direction !== undefined && entry.mode === "enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
			event.preventDefault()

			const selection = stepFrom({ row: entry.row, col: entry.col }, direction, axes, current, mergeList)
			const landed = passUnselectable(event, { kind: "select", selection, reveal: selection.active }, sheet, axes, current)

			commitTo(landed?.selection ?? null)
		}
	}

	// Ctrl+Enter: the entry goes into every selected cell (a merge's first one), a formula's relative references
	// moving from the active cell to each, as Excel fills a selection. The session lists the cells (fill.entry).
	// Checked and refused as an entry committed is: a malformed formula reopens it, the cells still selected.
	function fillSelection(): void {
		void grid.fillEditing()
		focusGrid()
	}

	// Ctrl+Shift+Enter: the formula entered as one array formula over the selected range (one cell of an existing array
	// formula enters over that array; the session decides), committed as Enter commits an entry: a malformed formula
	// reopens it. Several ranges are refused, as Excel refuses them, the entry kept open.
	function arraySelection(current: GridSelection): void {
		const { sheet, editing: entry } = grid.getSnapshot()
		const range = current.ranges.length === 1 ? current.ranges[0] : undefined

		if (entry === null) return

		if (range === undefined) {
			grid.refuse(
				{ reason: "multipleSelection" },
				{ type: "cells.array", sheet, range: spanOf(current.active, current.active), entry: entry.text }
			)

			return
		}

		commitTo(null, undefined, range)
	}

	function handleEditorBlur(event: FocusEvent<HTMLTextAreaElement>): void {
		const related = event.relatedTarget

		// Focus went to a control that edits the same entry (a formula bar marks itself so).
		if (related instanceof Element && related.closest("[data-sheet-editor]") !== null) return
		// The window or tab losing focus leaves the entry open: focus comes back to it.
		if (!document.hasFocus() || grid.holdsEntry()) return
		if (grid.getSnapshot().editing !== null) void grid.commitEditing(null)
	}

	function editorElement(element: HTMLDivElement | null): void {
		renderer.setEditor(element)
	}

	// The handle's calls into this render's closures (they read the latest props: onShortcut, bindings, onEditorKey).
	// Through a ref, so the handle itself changes only with the grid and the renderer: a handle made again on every
	// render would leave the ref null while the overlays' layout effects run (children's run before this one's), and an
	// overlay that places itself from the handle on mount (the touch menu, a note's card) would never show.
	const latest = useRef({ editByTouch, handleEditorKey })

	useLayoutEffect(() => {
		latest.current = { editByTouch, handleEditorKey }
	})

	useImperativeHandle(
		ref,
		() => ({
			focus: () => scrollerRef.current?.focus({ preventScroll: true }),
			reveal: point => renderer.reveal(point),
			goTo: point => {
				const current = grid.getSnapshot().layout

				if (grid.choose(cellSelection(point, current === null ? [] : grid.merges(current)))) renderer.reveal(point)
			},
			hit: (clientX, clientY) => renderer.hit(clientX, clientY, EDGE_SLOP),
			cellRect: point => renderer.cellRect(point),
			clientRect: point => {
				const box = renderer.cellRect(point)
				const root = rootRef.current

				if (box === null || root === null) return null

				const origin = root.getBoundingClientRect()

				return new DOMRect(origin.left + box.x, origin.top + box.y, box.width, box.height)
			},
			onFrame: listener => renderer.onFrame(listener),
			editActive: () => latest.current.editByTouch(),
			rangeRect: range => renderer.rangeRect(range),
			editorKey: event => {
				latest.current.handleEditorKey(event)
			},
			renderer
		}),
		[grid, renderer]
	)

	return (
		<div
			ref={rootRef}
			className={className === undefined ? "fo-sheet" : `fo-sheet ${className}`}
			data-editing={editing === null ? undefined : ""}
		>
			<canvas
				ref={cellsRef}
				className="fo-sheet-canvas"
				aria-hidden="true"
			/>
			<canvas
				ref={chromeRef}
				className="fo-sheet-canvas"
				aria-hidden="true"
			/>
			<div
				ref={scrollerRef}
				className="fo-sheet-scroller"
				role="grid"
				aria-label={label}
				aria-rowcount={SHEET_MAX_ROWS}
				aria-colcount={SHEET_MAX_COLS}
				aria-multiselectable="true"
				aria-readonly={readOnly}
				aria-activedescendant={layout === null || cellless ? undefined : activeId}
				tabIndex={0}
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerCancel}
				onPointerLeave={handlePointerLeave}
				onDoubleClick={handleDoubleClick}
				onKeyDown={handleKeyDown}
				onBlur={() => {
					// Keys waiting for a selection on its way are the grid's while it holds focus.
					if (jumpRef.current !== null) jumpRef.current.keys.length = 0
				}}
				onKeyUp={event => {
					if (event.target === event.currentTarget) cellDragKeys(event)
				}}
			>
				<div
					ref={extentRef}
					className="fo-sheet-extent"
				>
					<div
						ref={activeRef}
						role="row"
						aria-rowindex={activeAt.row + 1}
						className="fo-sheet-a11y"
					>
						<div
							id={activeId}
							role="gridcell"
							aria-colindex={activeAt.col + 1}
							aria-selected="true"
							aria-readonly={readOnly}
						>
							{active.text}
						</div>
						{/* Focused for a moment as a finger opens an entry (editByTouch): the soft keyboard comes up for it. */}
						<input
							ref={sinkRef}
							className="fo-sheet-touch-sink"
							aria-hidden="true"
							tabIndex={-1}
							autoComplete="off"
							autoCapitalize="off"
							spellCheck={false}
							onBlur={event => {
								event.currentTarget.value = ""
							}}
						/>
					</div>
				</div>
			</div>
			{children === undefined ? null : <div className="fo-sheet-overlays">{children}</div>}
			{editing === null ? null : (
				<CellEditor
					id={editorId}
					label={editorLabel}
					text={editing.text}
					invalid={editing.invalid}
					backdrop={backdrop}
					element={editorElement}
					onText={text => grid.setEditText(text)}
					onKeyDown={handleEditorKey}
					onBlur={handleEditorBlur}
				/>
			)}
			<div
				className="fo-sheet-live"
				role="status"
				aria-live="polite"
				aria-atomic="true"
			>
				{liveText}
			</div>
			<div
				ref={tipRef}
				className="fo-sheet-tip"
				role="status"
				hidden
			/>
			{/* The fill handle (fill.ts): placed on every frame; Ctrl+D, Ctrl+R and the Series dialog do the same by keys. */}
			<div
				ref={handleRef}
				className="fo-sheet-fill-handle"
				aria-hidden="true"
				hidden
				onPointerDown={handleFillDown}
				onPointerMove={handleFillMove}
				onPointerUp={handleFillUp}
				onPointerCancel={handleFillCancel}
				onDoubleClick={handleFillDoubleClick}
			/>
			{/* A touch selection's start handle: dragged, the selection follows the finger (touch/gestures.ts). */}
			<div
				ref={startHandleRef}
				className="fo-sheet-touch-handle"
				aria-hidden="true"
				hidden
				onPointerDown={handleStartDown}
				onPointerMove={handleStartMove}
				onPointerUp={event => handleStartEnd(event, true)}
				onPointerCancel={event => handleStartEnd(event, false)}
			/>
		</div>
	)
}
