import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react"
import { Selection, type EditorState } from "prosemirror-state"
import { useTranslation } from "react-i18next"
import {
	AlignVerticalJustifyCenterIcon,
	AlignVerticalJustifyEndIcon,
	AlignVerticalJustifyStartIcon,
	BetweenHorizontalEndIcon,
	BetweenHorizontalStartIcon,
	BetweenVerticalEndIcon,
	BetweenVerticalStartIcon,
	Grid2x2Icon,
	PaintBucketIcon,
	PenLineIcon,
	RotateCwSquareIcon,
	SquareDashedIcon,
	TableCellsMergeIcon,
	TableCellsSplitIcon,
	TableIcon,
	TableRowsSplitIcon,
	Trash2Icon,
	UnfoldHorizontalIcon,
	UnfoldVerticalIcon,
	type LucideIcon
} from "lucide-react"
import {
	CELL_MARGIN_PRESETS,
	TABLE_STYLE_GALLERY,
	canMerge,
	canSplit,
	cellAt,
	cellBordersOps,
	cellPropsOp,
	cellTextOf,
	columnsBox,
	oneStep,
	selectionRange,
	tableCommandOps,
	tableShapeOfLayer,
	tableStyleOp,
	wholeTable,
	type CellBorderPreset,
	type CellRange,
	type DesignThemeInfo,
	type ShapeRef,
	type TableCommand,
	type TableCellProps,
	type TableShape
} from "@filen/office/core/presentation"
import type { SheetBorderEdges } from "@filen/office/core/sheet"
import type { SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import {
	createTextEditing,
	pressTarget,
	selectedShapes,
	useShapeSelection,
	useTextEditing,
	type ShapeSelection,
	type SlideShape
} from "@filen/office/react/presentation"
import { FormDialog } from "@/components/dialogs/formDialog"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { OUTLINE_WEIGHTS, STANDARD_SWATCHES } from "@/features/office/lib/officeControls"
import { DocxColorButton } from "@/features/preview/components/docxFormatControls"
import { fromTwips, lengthUnit, toTwips, type DocxLengthUnit } from "@/features/preview/components/docxEditor.logic"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { designState } from "@/features/presentation/components/design/designState"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { BorderIcon } from "@/features/spreadsheet/toolbar/bordersMenu"
import type { PresentationGroups, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { usePresentationEditor } from "@/features/presentation/hooks/usePresentationSession"
import type { PreviewKey } from "@/lib/i18n"

// The Table tab (PowerPoint's Table Layout and Table Design in one): rows and columns beside the selected cells (a
// range Shift+pressed, Shift+dragged or Shift+arrowed over the table, else the cell the caret is in, else the whole table), delete,
// merge and split, distribute, the style gallery, the style options, the cells' shading, their borders (drawn with
// the pen's weight and colour), and their text's vertical alignment, direction and margins. The table's structure
// comes from its render layer (SlideLayer.table); every command is one op through the editor's session, several ops
// as one batch.

const BUTTON = 30
const MENU = 44

// The table frame selected alone on the slide in view, its base layer and its structure.
interface SelectedTable {
	readonly target: ShapeRef
	readonly frame: SlideShape
	readonly layer: SlideLayer & { readonly table: NonNullable<SlideLayer["table"]> }
	readonly shape: TableShape
}

function tableLayer(render: SlideRender | undefined, id: number): SelectedTable["layer"] | undefined {
	// A group member's table layer names the member; its box is the group's.
	const layer = render?.layers.find(
		each => each.table !== undefined && each.box !== undefined && (each.box.id === id || each.shape.id === id)
	)

	return layer?.table === undefined ? undefined : (layer as SelectedTable["layer"])
}

function useSelectedTable(editor: PresentationRibbonEditor): SelectedTable | undefined {
	const state = useShapeSelection(editor.selection)
	const selected = selectedShapes(editor.render, state)
	const only = selected.length === 1 && selected[0]?.role === "table" ? selected[0] : undefined
	const render = editor.render
	const layer = only === undefined ? undefined : tableLayer(render, only.id)

	if (only === undefined || layer === undefined || render === undefined) return undefined

	return { target: { slide: render.ref, id: only.id }, frame: only, layer, shape: tableShapeOfLayer(layer.table) }
}

// A store no body opens in (an editor without text editing).
const NO_TEXT = createTextEditing()

// ---- cell ranges -------------------------------------------------------------------------------------------------

// The cells selected in one table frame: from `anchor` (the cell first pressed, or the one the caret was in) to
// `head`, the cell the press or Shift+arrow reached, in whole merged cells.
interface CellRangeSelection {
	readonly table: ShapeRef
	readonly anchor: CellRange
	readonly head: CellRange
	readonly range: CellRange
}

interface CellRangeStore {
	readonly get: () => CellRangeSelection | undefined
	readonly set: (next: CellRangeSelection | undefined) => void
	readonly subscribe: (listener: () => void) => () => void
}

// One range per editor (its shape selection), shared by the range layer on the slide and the Table tab.
const rangeStores = new WeakMap<ShapeSelection, CellRangeStore>()

function sameCells(a: CellRange, b: CellRange): boolean {
	return a.row === b.row && a.col === b.col && a.rows === b.rows && a.cols === b.cols
}

// Whether two selections are the same cells of the same table: a drag within one cell sets an equal one on every move.
function sameRangeSelection(a: CellRangeSelection | undefined, b: CellRangeSelection | undefined): boolean {
	if (a === undefined || b === undefined) return a === b

	return sameShape(a.table, b.table) && sameCells(a.anchor, b.anchor) && sameCells(a.head, b.head) && sameCells(a.range, b.range)
}

export function rangeStoreOf(selection: ShapeSelection): CellRangeStore {
	let store = rangeStores.get(selection)

	if (store === undefined) {
		let current: CellRangeSelection | undefined
		const listeners = new Set<() => void>()

		store = {
			get: () => current,
			set: next => {
				// An equal selection keeps the current one: subscribers re-render only when the cells change.
				if (sameRangeSelection(next, current)) return

				current = next

				for (const listener of listeners) listener()
			},
			subscribe: listener => {
				listeners.add(listener)

				return () => {
					listeners.delete(listener)
				}
			}
		}
		rangeStores.set(selection, store)
	}

	return store
}

function sameShape(a: ShapeRef, b: ShapeRef): boolean {
	return a.slide === b.slide && a.id === b.id
}

// The cells between `anchor` and `to`, in whole merged cells.
export function rangeBetween(shape: TableShape, anchor: CellRange, to: CellRange): CellRange {
	const row = Math.min(anchor.row, to.row)
	const col = Math.min(anchor.col, to.col)

	return selectionRange(shape, {
		row,
		col,
		rows: Math.max(anchor.row + anchor.rows, to.row + to.rows) - row,
		cols: Math.max(anchor.col + anchor.cols, to.col + to.cols) - col
	})
}

// The rows and columns one Shift+arrow moves a range's head by.
const STEPS: Readonly<Record<string, readonly [number, number]>> = {
	ArrowUp: [-1, 0],
	ArrowDown: [1, 0],
	ArrowLeft: [0, -1],
	ArrowRight: [0, 1]
}

// The merged cell (its origin and span) that covers row, col; undefined past the table.
function areaAt(shape: TableShape, row: number, col: number): CellRange | undefined {
	const area = shape.areas.find(each => row >= each.r && row < each.r + each.rows && col >= each.c && col < each.c + each.cols)

	return area === undefined ? undefined : { row: area.r, col: area.c, rows: area.rows, cols: area.cols }
}

// A range's head moved one cell by an arrow key (`key`, KeyboardEvent.key), past its whole merged cell, and the range
// from `anchor` to it; undefined when the key is no arrow or the head is at the table's edge that way.
export function extendRange(
	shape: TableShape,
	anchor: CellRange,
	head: CellRange,
	key: string
): { readonly head: CellRange; readonly range: CellRange } | undefined {
	const step = STEPS[key]

	if (step === undefined) return undefined

	const [down, right] = step
	const row = down > 0 ? head.row + head.rows : down < 0 ? head.row - 1 : head.row
	const col = right > 0 ? head.col + head.cols : right < 0 ? head.col - 1 : head.col
	const next = areaAt(shape, row, col)

	return next === undefined ? undefined : { head: next, range: rangeBetween(shape, anchor, next) }
}

// The other horizontal arrow: Left and Right swap where a right-to-left paragraph or table mirrors them.
function mirrored(key: string): string {
	return key === "ArrowLeft" ? "ArrowRight" : key === "ArrowRight" ? "ArrowLeft" : key
}

// Whether the caret is where a Shift+arrow leaves the cell's text (PowerPoint's rule): at its end for the forward keys
// (Right, or Left in a right-to-left paragraph, and Down), at its start for the backward ones. Elsewhere the key
// extends the text selection.
function atTextEdge(state: EditorState, key: string, rtl: boolean): boolean {
	const head = state.selection.head
	const logical = rtl ? mirrored(key) : key

	return logical === "ArrowRight" || logical === "ArrowDown"
		? head === Selection.atEnd(state.doc).to
		: head === Selection.atStart(state.doc).from
}

function withinTable(shape: TableShape, range: CellRange): boolean {
	return range.row >= 0 && range.col >= 0 && range.row + range.rows <= shape.heights.length && range.col + range.cols <= shape.grid.length
}

// The cell area the caret is in, when a cell of this table is open.
function openArea(open: ShapeRef | undefined, table: SelectedTable): CellRange | undefined {
	if (open === undefined || !sameShape(open, table.target) || open.cell === undefined) return undefined

	const area = table.shape.areas.find(each => each.r === open.cell?.row && each.c === open.cell.col)

	return area === undefined ? undefined : { row: area.r, col: area.c, rows: area.rows, cols: area.cols }
}

// The cell nearest to row, col of a table those may no longer be in.
function nearestCell(shape: TableShape, { row, col }: { readonly row: number; readonly col: number }): CellRange {
	const near = {
		row: Math.max(0, Math.min(row, shape.heights.length - 1)),
		col: Math.max(0, Math.min(col, shape.grid.length - 1))
	}

	return areaAt(shape, near.row, near.col) ?? { ...near, rows: 1, cols: 1 }
}

// The range `held` as `table` is now: one whose rows or columns are gone (deleted) is the nearest cell left, or none
// while a cell of the table is open, which the commands then act on.
function heldRange(held: CellRangeSelection | undefined, open: ShapeRef | undefined, table: SelectedTable): CellRangeSelection | undefined {
	if (held === undefined || !sameShape(held.table, table.target)) return undefined
	if (withinTable(table.shape, held.range)) return held
	if (open?.cell !== undefined && sameShape(open, table.target)) return undefined

	const cell = nearestCell(table.shape, held.range)

	return { table: held.table, anchor: cell, head: cell, range: cell }
}

// The cells the table commands act on: the selected range, else the cell open in the text editor (the nearest one left
// when it is gone), else the whole table.
function useCells(editor: PresentationRibbonEditor, table: SelectedTable | undefined): CellRange | undefined {
	const open = useTextEditing(editor.text ?? NO_TEXT)?.shape
	const store = rangeStoreOf(editor.selection)
	const ranged = useSyncExternalStore(store.subscribe, store.get)

	if (table === undefined) return undefined

	const held = heldRange(ranged, open, table)

	if (held !== undefined) return selectionRange(table.shape, held.range)
	if (open?.cell !== undefined && sameShape(open, table.target)) return openArea(open, table) ?? nearestCell(table.shape, open.cell)

	return wholeTable(table.shape)
}

// A point of the slide (slide px) in the table layer's px, through the inverse of its matrix.
function layerPoint(layer: SlideLayer, at: { readonly x: number; readonly y: number }): { x: number; y: number } | undefined {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = layer.matrix
	const determinant = a * d - b * c

	if (determinant === 0) return undefined

	return { x: (d * (at.x - e) - c * (at.y - f)) / determinant, y: (-b * (at.x - e) + a * (at.y - f)) / determinant }
}

// The point of the table nearest to `point` (both in its layer's px), inside its edges: what lies just past one is no cell.
function pointInTable(
	table: NonNullable<SlideLayer["table"]>,
	point: { readonly x: number; readonly y: number }
): { x: number; y: number } {
	const inside = (value: number, edges: readonly number[]): number => {
		const end = edges[edges.length - 1] ?? 0
		const inset = Math.min(end / 2, 0.01)

		return Math.min(Math.max(value, inset), end - inset)
	}

	return { x: inside(point.x, table.columnEdges), y: inside(point.y, table.rowEdges) }
}

// The cell range layer over the slide in view (SlideView's overlay slot, beside the selection layer): with a table
// selected alone, Shift+press on a cell selects the cells from the caret's cell (or the range's first cell) to it,
// and dragging on extends it; a plain press, or one on a handle of the table or a shape over it, clears the range and
// does what it always does (select, move, resize, enter a cell). From the keyboard, Shift+arrow with the caret at the
// edge of an open cell's text selects from that cell on, and Shift+arrows move the range's far end; a plain arrow
// clears the range and moves the caret, Escape clears it. It draws the range and announces its size.
export function PresentationTableRange({ editor, scale }: { editor: PresentationRibbonEditor; scale: number }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const controller = useTextEditing(editor.text ?? NO_TEXT)
	const store = rangeStoreOf(editor.selection)
	const ranged = useSyncExternalStore(store.subscribe, store.get)
	const rootRef = useRef<HTMLDivElement | null>(null)
	const { render } = editor
	const editable = editor.info.editable
	// What the listeners read: the latest table, open cell's editor, slide and scale.
	const latest = useRef({ table, controller, render, editable, scale })

	useEffect(() => {
		latest.current = { table, controller, render, editable, scale }

		// A range belongs to the table it was made in: another selection drops it (a render in flight after a command,
		// with the table still the one selected, keeps it). Deleted rows and columns leave one of the cells still there.
		const held = store.get()
		const selected = editor.selection.getSnapshot()
		const stillSelected =
			held !== undefined && selected.slide === held.table.slide && selected.ids.length === 1 && selected.ids[0] === held.table.id

		store.set(table === undefined ? (stillSelected ? held : undefined) : heldRange(held, controller?.shape, table))
	})

	useEffect(() => {
		const host = rootRef.current?.parentElement

		if (host === null || host === undefined) return

		let dragging: number | undefined

		// The pointer on the slide (slide px).
		const slidePoint = (event: PointerEvent): { x: number; y: number } | undefined => {
			const k = latest.current.scale
			const rect = rootRef.current?.getBoundingClientRect()

			return rect === undefined || k <= 0 ? undefined : { x: (event.clientX - rect.left) / k, y: (event.clientY - rect.top) / k }
		}

		// `nearest`: past the table's edge, the cell there.
		const cellUnder = (event: PointerEvent, nearest = false): CellRange | undefined => {
			const selected = latest.current.table
			const at = slidePoint(event)

			if (selected === undefined || at === undefined) return undefined

			const point = layerPoint(selected.layer, at)

			if (point === undefined) return undefined

			const { x, y } = nearest ? pointInTable(selected.layer.table, point) : point

			return cellAt(selected.layer.table, selected.shape.areas, x, y)
		}

		// Whether a press is the selection layer's: on a handle of the table, or on a shape over it.
		const covered = (event: PointerEvent, selected: SelectedTable): boolean => {
			const { render: shown, editable: resizes, scale: k } = latest.current
			const at = slidePoint(event)

			if (shown === undefined || at === undefined) return false

			const pressed = pressTarget(
				shown,
				[selected.target.id],
				{ placed: [selected.frame], scale: k, editable: resizes, touch: event.pointerType === "touch" },
				{ x: at.x * EMU_PER_PX, y: at.y * EMU_PER_PX }
			)

			if (pressed?.kind !== "shape") return pressed !== undefined

			const { shape } = pressed.target

			// Where the table's rows grew past its frame, the press can hit a shape behind the table: the cell is over it.
			return shape.id !== selected.target.id && (shape.layers.at(-1) ?? Infinity) > shown.layers.indexOf(selected.layer)
		}

		const extend = (cell: CellRange, anchor: CellRange): void => {
			const selected = latest.current.table

			if (selected !== undefined)
				store.set({ table: selected.target, anchor, head: cell, range: rangeBetween(selected.shape, anchor, cell) })
		}

		const down = (event: PointerEvent): void => {
			const selected = latest.current.table

			if (selected === undefined || event.button !== 0) return

			const cell = cellUnder(event)

			if (!event.shiftKey || cell === undefined || covered(event, selected)) {
				store.set(undefined)

				return
			}

			const held = store.get()
			const caret = openArea(latest.current.controller?.shape, selected)
			const anchor = held !== undefined && sameShape(held.table, selected.target) ? held.anchor : (caret ?? cell)

			// Shift+press inside the open cell selects its text.
			if (held === undefined && caret?.row === cell.row && caret.col === cell.col) return

			event.preventDefault()
			event.stopPropagation()
			extend(cell, anchor)
			dragging = event.pointerId

			try {
				host.setPointerCapture(event.pointerId)
			} catch {
				// A pointer that already ended has nothing to capture.
			}
		}

		const move = (event: PointerEvent): void => {
			if (dragging !== event.pointerId) return

			event.stopPropagation()

			// Past an edge of the table, the range follows the pointer along it.
			const cell = cellUnder(event, true)
			const held = store.get()

			if (cell !== undefined && held !== undefined) extend(cell, held.anchor)
		}

		const up = (event: PointerEvent): void => {
			if (dragging !== event.pointerId) return

			event.stopPropagation()
			dragging = undefined
		}

		// Before the open cell's text editor (inside the host) sees the key.
		const key = (event: KeyboardEvent): void => {
			const { table: selected, controller: editing } = latest.current

			if (selected === undefined || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return

			const held = store.get()
			const mine = held !== undefined && sameShape(held.table, selected.target) ? held : undefined

			if (event.key === "Escape") {
				if (mine === undefined) return

				event.preventDefault()
				event.stopPropagation()
				store.set(undefined)

				return
			}

			if (STEPS[event.key] === undefined) return

			if (!event.shiftKey) {
				if (mine !== undefined) store.set(undefined)

				return
			}

			const caret = mine === undefined ? openArea(editing?.shape, selected) : undefined

			if (mine === undefined && (caret === undefined || editing === undefined || !atTextEdge(editing.state, event.key, editing.rtl)))
				return

			const anchor = mine?.anchor ?? caret
			const from = mine?.head ?? caret

			if (anchor === undefined || from === undefined) return

			event.preventDefault()
			event.stopPropagation()

			// An a:tblPr@rtl table draws its first column on the right: the arrow moves to the visually adjacent cell.
			const next = extendRange(
				selected.shape,
				anchor,
				from,
				selected.layer.table.flags.rtl === true ? mirrored(event.key) : event.key
			)

			if (next === undefined) return

			// Back on the cell it started from: the caret's cell again, no range.
			store.set(
				next.head.row === anchor.row && next.head.col === anchor.col
					? undefined
					: { table: selected.target, anchor, head: next.head, range: next.range }
			)
		}

		host.addEventListener("pointerdown", down, true)
		host.addEventListener("pointermove", move, true)
		host.addEventListener("pointerup", up, true)
		host.addEventListener("pointercancel", up, true)
		host.addEventListener("keydown", key, true)

		return () => {
			host.removeEventListener("keydown", key, true)
			host.removeEventListener("pointerdown", down, true)
			host.removeEventListener("pointermove", move, true)
			host.removeEventListener("pointerup", up, true)
			host.removeEventListener("pointercancel", up, true)
		}
	}, [store])

	const held = table === undefined ? undefined : heldRange(ranged, controller?.shape, table)
	const shown = held === undefined || table === undefined ? undefined : selectionRange(table.shape, held.range)
	const edges = table?.layer.table
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = table?.layer.matrix ?? []
	const columns = shown === undefined || edges === undefined ? undefined : columnsBox(edges, shown.col, shown.cols)
	const x = columns?.x ?? 0
	const y = shown === undefined ? 0 : (edges?.rowEdges[shown.row] ?? 0)

	return (
		<div
			ref={rootRef}
			className="pointer-events-none absolute inset-0"
		>
			{shown === undefined ? null : (
				<div
					aria-hidden="true"
					className="absolute top-0 left-0 origin-top-left"
					style={{
						transform: `matrix(${String(a * scale)}, ${String(b * scale)}, ${String(c * scale)}, ${String(d * scale)}, ${String(e * scale)}, ${String(f * scale)})`
					}}
				>
					<div
						className="absolute bg-primary/20 outline-2 outline-primary"
						style={{
							left: x,
							top: y,
							width: columns?.width ?? 0,
							height: (edges?.rowEdges[shown.row + shown.rows] ?? y) - y
						}}
					/>
				</div>
			)}
			<span
				className="sr-only"
				aria-live="polite"
			>
				{shown === undefined ? "" : t("previewPptxTableRangeSelected", { rows: shown.rows, cols: shown.cols })}
			</span>
		</div>
	)
}

// The cell of a table frame under a point of the slide (slide px; just outside the table, its nearest cell), for entering
// a cell's text: undefined for a shape that is not a table. The frame's matrix places the table's px on the slide.
export function tableCellAt(
	render: SlideRender | undefined,
	shape: ShapeRef,
	at: { readonly x: number; readonly y: number } | undefined
): ShapeRef {
	const layer = render === undefined ? undefined : tableLayer(render, shape.id)

	if (layer === undefined) return shape

	const areas = tableShapeOfLayer(layer.table).areas
	const first = areas[0]
	const point = at === undefined ? undefined : layerPoint(layer, at)

	if (point === undefined) return first === undefined ? shape : { ...shape, cell: { row: first.r, col: first.c } }

	const { x, y } = pointInTable(layer.table, point)
	const cell = cellAt(layer.table, areas, x, y)

	return cell === undefined ? shape : { ...shape, cell: { row: cell.row, col: cell.col } }
}

function run(editor: PresentationRibbonEditor, ops: Parameters<typeof oneStep>[0]): void {
	const [op] = oneStep(ops)

	if (op !== undefined) void editor.command(op)
}

const LINE_COMMANDS: readonly { readonly command: TableCommand; readonly label: PreviewKey; readonly icon: LucideIcon }[] = [
	{ command: "insertAbove", label: "previewPptxTableInsertAbove", icon: BetweenHorizontalStartIcon },
	{ command: "insertBelow", label: "previewPptxTableInsertBelow", icon: BetweenHorizontalEndIcon },
	{ command: "insertLeft", label: "previewPptxTableInsertLeft", icon: BetweenVerticalStartIcon },
	{ command: "insertRight", label: "previewPptxTableInsertRight", icon: BetweenVerticalEndIcon }
]

function RowsColumnsControls({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const cells = useCells(editor, table)
	const focus = useCommandMenuFocus()
	const command = (which: TableCommand): void => {
		if (table === undefined || cells === undefined) return

		const [op] = oneStep(tableCommandOps(table.target, table.shape, cells, which, table.layer.table.flags.rtl === true))

		if (op === undefined) return

		const store = rangeStoreOf(editor.selection)
		const held = store.get()

		void editor.command(op).then(result => {
			// The selected cells went with their rows or columns: the first of them is selected on, or the open cell, never the
			// ones that moved into their place.
			if (!result.ok || held === undefined || store.get() !== held || (which !== "deleteRows" && which !== "deleteColumns")) return

			const cell = { row: cells.row, col: cells.col, rows: 1, cols: 1 }

			store.set(
				editor.text?.active?.shape.cell === undefined ? { table: held.table, anchor: cell, head: cell, range: cell } : undefined
			)
		})
	}

	return (
		<>
			{LINE_COMMANDS.map(({ command: which, label, icon: Icon }) => (
				<RibbonButton
					key={which}
					label={t(label)}
					icon={<Icon />}
					disabled={table === undefined}
					onClick={() => {
						command(which)
					}}
				/>
			))}
			<DropdownMenu onOpenChange={focus.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxTableDelete")}
					icon={<Trash2Icon />}
					disabled={table === undefined}
				/>
				<DropdownMenuContent
					finalFocus={focus.finalFocus}
					data-preview-surface
				>
					{(
						[
							["deleteRows", "previewPptxTableDeleteRows"],
							["deleteColumns", "previewPptxTableDeleteColumns"],
							["deleteTable", "previewPptxTableDeleteTable"]
						] as const
					).map(([which, label]) => (
						<DropdownMenuItem
							key={which}
							onClick={() => {
								focus.kept()
								command(which)
							}}
						>
							{t(label)}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	)
}

function MergeControls({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const cells = useCells(editor, table)
	const single = cells !== undefined && table !== undefined && canSplit(table.shape, cells)

	return (
		<>
			<RibbonButton
				label={t("previewPptxTableMergeCells")}
				icon={<TableCellsMergeIcon />}
				disabled={table === undefined || cells === undefined || !canMerge(table.shape, cells)}
				onClick={() => {
					if (table !== undefined && cells !== undefined) run(editor, tableCommandOps(table.target, table.shape, cells, "merge"))
				}}
			/>
			<RibbonButton
				label={t("previewPptxTableSplitCells")}
				icon={<TableCellsSplitIcon />}
				disabled={!single}
				onClick={() => {
					if (table !== undefined && cells !== undefined) run(editor, tableCommandOps(table.target, table.shape, cells, "split"))
				}}
			/>
		</>
	)
}

function SizeControls({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const cells = useCells(editor, table)

	return (
		<>
			<RibbonButton
				label={t("previewPptxTableDistributeRows")}
				icon={<UnfoldVerticalIcon />}
				disabled={table === undefined}
				onClick={() => {
					if (table !== undefined && cells !== undefined)
						run(editor, tableCommandOps(table.target, table.shape, cells, "distributeRows"))
				}}
			/>
			<RibbonButton
				label={t("previewPptxTableDistributeColumns")}
				icon={<UnfoldHorizontalIcon />}
				disabled={table === undefined}
				onClick={() => {
					if (table !== undefined && cells !== undefined)
						run(editor, tableCommandOps(table.target, table.shape, cells, "distributeColumns"))
				}}
			/>
		</>
	)
}

// A colour's luma (0-255) from its RRGGBB hex.
function luma(hex: string): number {
	const value = Number.parseInt(hex, 16)

	return ((value >> 16) & 255) * 0.299 + ((value >> 8) & 255) * 0.587 + (value & 255) * 0.114
}

// A gallery style's swatch in the current slide's theme: accent N, or dk1 for the dark style; none when the theme or that
// accent is unknown. dk1 is the theme slot unmapped, while colors carries bg1/tx1 through the master's colour map, so dk1 is
// the text colour on a light-mapped master and the background on a dark-mapped one: the darker of the two.
function tableStyleSwatch(colors: DesignThemeInfo["colors"], accent: number | undefined): string | undefined {
	const rgb =
		colors === undefined
			? undefined
			: accent === undefined
				? luma(colors.background) <= luma(colors.text)
					? colors.background
					: colors.text
				: colors.accents[accent - 1]

	return rgb === undefined ? undefined : `#${rgb}`
}

function StylesMenu({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const focus = useCommandMenuFocus()
	const colors = designState(usePresentationEditor()?.editor).current?.colors
	// ODF has no table styles of these (an ODP table carries its look in its cells).
	const pptx = editor.info.format !== "odp"

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewPptxTableStyles")}
				icon={<TableIcon />}
				disabled={table === undefined || !pptx}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{TABLE_STYLE_GALLERY.map(style => {
					const swatch = tableStyleSwatch(colors, style.accent)

					return (
						<DropdownMenuItem
							key={style.id}
							onClick={() => {
								focus.kept()

								if (table !== undefined) void editor.command(tableStyleOp(table.target, { styleId: style.id }))
							}}
						>
							{swatch === undefined ? null : (
								<span
									aria-hidden="true"
									className="size-4 rounded-sm ring-1 ring-border"
									style={{ backgroundColor: swatch }}
								/>
							)}
							{style.accent === undefined
								? t("previewPptxTableStyleDark")
								: t("previewPptxTableStyleAccent", { accent: style.accent })}
						</DropdownMenuItem>
					)
				})}
				<DropdownMenuItem
					onClick={() => {
						focus.kept()

						if (table !== undefined) void editor.command(tableStyleOp(table.target, { styleId: null }))
					}}
				>
					{t("previewPptxTableStyleNone")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

const OPTIONS: readonly {
	readonly flag: "firstRow" | "lastRow" | "bandRow" | "firstCol" | "lastCol" | "bandCol"
	readonly label: PreviewKey
}[] = [
	{ flag: "firstRow", label: "previewPptxTableHeaderRow" },
	{ flag: "lastRow", label: "previewPptxTableTotalRow" },
	{ flag: "bandRow", label: "previewPptxTableBandedRows" },
	{ flag: "firstCol", label: "previewPptxTableFirstColumn" },
	{ flag: "lastCol", label: "previewPptxTableLastColumn" },
	{ flag: "bandCol", label: "previewPptxTableBandedColumns" }
]

function OptionsMenu({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const focus = useCommandMenuFocus()
	const flags = table?.layer.table.flags

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewPptxTableOptions")}
				icon={<TableRowsSplitIcon />}
				disabled={table === undefined || editor.info.format === "odp"}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{OPTIONS.map(option => (
					<DropdownMenuCheckboxItem
						key={option.flag}
						checked={flags?.[option.flag] === true}
						onCheckedChange={checked => {
							focus.kept()

							if (table !== undefined) void editor.command(tableStyleOp(table.target, { flag: option.flag, on: checked }))
						}}
					>
						{t(option.label)}
					</DropdownMenuCheckboxItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function ShadingControl({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const cells = useCells(editor, table)

	return (
		<DocxColorButton
			label={t("previewPptxTableShading")}
			icon={<PaintBucketIcon />}
			rgb={undefined}
			disabled={table === undefined}
		>
			{close => (
				<DocxColorGrid
					theme={[]}
					standard={STANDARD_SWATCHES}
					chosen={undefined}
					none={{ label: t("previewPptxTableNoShading"), key: "none" }}
					onPick={swatch => {
						close()

						if (table !== undefined && cells !== undefined)
							void editor.command(
								cellPropsOp(table.target, table.shape, cells, {
									fill: swatch === null ? "none" : { kind: "solid", color: { kind: "srgb", rgb: swatch.rgb } }
								})
							)
					}}
				/>
			)}
		</DocxColorButton>
	)
}

// ---- borders ------------------------------------------------------------------------------------------------------

const EMU_PER_PT = 12_700
const EMU_PER_PX = 9525
// The pen's Automatic colour.
const AUTOMATIC_PEN = "000000"

// The line the Borders menu draws: its weight (pt) and colour (RRGGBB).
interface Pen {
	readonly points: number
	readonly rgb: string
}

interface PenStore {
	readonly get: () => Pen
	readonly set: (next: Pen) => void
	readonly subscribe: (listener: () => void) => () => void
}

// One pen per editor, kept while the ribbon refits (a control in an overflow popup remounts).
const penStores = new WeakMap<ShapeSelection, PenStore>()

function penStoreOf(selection: ShapeSelection): PenStore {
	let store = penStores.get(selection)

	if (store === undefined) {
		let current: Pen = { points: 1, rgb: AUTOMATIC_PEN }
		const listeners = new Set<() => void>()

		store = {
			get: () => current,
			set: next => {
				current = next

				for (const listener of listeners) listener()
			},
			subscribe: listener => {
				listeners.add(listener)

				return () => {
					listeners.delete(listener)
				}
			}
		}
		penStores.set(selection, store)
	}

	return store
}

const THIN = { style: "thin" } as const

const BORDER_PRESETS: readonly { readonly preset: CellBorderPreset; readonly label: PreviewKey; readonly edges: SheetBorderEdges }[] = [
	{ preset: "bottom", label: "previewPptxTableBordersBottom", edges: { bottom: THIN } },
	{ preset: "top", label: "previewPptxTableBordersTop", edges: { top: THIN } },
	{ preset: "left", label: "previewPptxTableBordersLeft", edges: { left: THIN } },
	{ preset: "right", label: "previewPptxTableBordersRight", edges: { right: THIN } },
	{ preset: "none", label: "previewPptxTableBordersNone", edges: {} },
	{
		preset: "all",
		label: "previewPptxTableBordersAll",
		edges: { top: THIN, bottom: THIN, left: THIN, right: THIN, insideHorizontal: THIN, insideVertical: THIN }
	},
	{ preset: "outside", label: "previewPptxTableBordersOutside", edges: { top: THIN, bottom: THIN, left: THIN, right: THIN } },
	{ preset: "inside", label: "previewPptxTableBordersInside", edges: { insideHorizontal: THIN, insideVertical: THIN } },
	{ preset: "insideH", label: "previewPptxTableBordersInsideH", edges: { insideHorizontal: THIN } },
	{ preset: "insideV", label: "previewPptxTableBordersInsideV", edges: { insideVertical: THIN } },
	{ preset: "tl2br", label: "previewPptxTableBordersDiagonalDown", edges: { diagonalDown: THIN } },
	{ preset: "bl2tr", label: "previewPptxTableBordersDiagonalUp", edges: { diagonalUp: THIN } }
]

function BordersControls({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const cells = useCells(editor, table)
	const store = penStoreOf(editor.selection)
	const pen = useSyncExternalStore(store.subscribe, store.get)
	const borders = useCommandMenuFocus()
	const weights = useCommandMenuFocus()
	const disabled = table === undefined || cells === undefined

	return (
		<>
			<DropdownMenu onOpenChange={borders.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxTableBorders")}
					icon={<Grid2x2Icon />}
					disabled={disabled}
				/>
				<DropdownMenuContent
					finalFocus={borders.finalFocus}
					data-preview-surface
				>
					{BORDER_PRESETS.map(({ preset, label, edges }, index) => (
						<div key={preset}>
							{index === 4 || index === 10 ? <DropdownMenuSeparator /> : null}
							<DropdownMenuItem
								onClick={() => {
									borders.kept()

									if (table === undefined || cells === undefined) return

									run(
										editor,
										cellBordersOps(
											table.target,
											table.shape,
											cells,
											preset,
											{
												w: Math.round(pen.points * EMU_PER_PT),
												fill: { kind: "solid", color: { kind: "srgb", rgb: pen.rgb } }
											},
											table.layer.table.flags.rtl === true
										)
									)
								}}
							>
								<BorderIcon edges={edges} />
								{t(label)}
							</DropdownMenuItem>
						</div>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu onOpenChange={weights.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxTablePenWeight")}
					icon={<PenLineIcon />}
					disabled={disabled}
				/>
				<DropdownMenuContent
					finalFocus={weights.finalFocus}
					data-preview-surface
				>
					<DropdownMenuRadioGroup
						value={String(pen.points)}
						onValueChange={(value: string) => {
							weights.kept()
							store.set({ ...pen, points: Number(value) })
						}}
					>
						{OUTLINE_WEIGHTS.map(points => (
							<DropdownMenuRadioItem
								key={points}
								value={String(points)}
							>
								{t("previewPptxShapeOutlinePoints", { points })}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<DocxColorButton
				label={t("previewPptxTablePenColor")}
				icon={<PenLineIcon />}
				rgb={pen.rgb}
				disabled={disabled}
			>
				{close => (
					<DocxColorGrid
						theme={[]}
						standard={STANDARD_SWATCHES}
						chosen={pen.rgb}
						none={{ label: t("previewOfficeColorAutomatic"), key: AUTOMATIC_PEN }}
						onPick={swatch => {
							close()
							store.set({ ...pen, rgb: swatch === null ? AUTOMATIC_PEN : swatch.rgb.toUpperCase() })
						}}
					/>
				)}
			</DocxColorButton>
		</>
	)
}

// ---- alignment, direction and margins ------------------------------------------------------------------------------

// What every selected area shares of its text layout (SlideLayer.table.cellText) and margins (px): a value when all
// agree, else undefined.
function sharedCellFormat(table: SelectedTable, cells: CellRange) {
	const layer = table.layer.table
	const areas = layer.areas
	let anchor: string | undefined
	let direction: string | undefined
	const margins: (number | undefined)[] = []
	let first = true

	for (let k = 0; k + 3 < areas.length; k += 4) {
		const row = areas[k] ?? 0
		const col = areas[k + 1] ?? 0

		if (row < cells.row || row >= cells.row + cells.rows || col < cells.col || col >= cells.col + cells.cols) continue

		const text = cellTextOf(layer.cellText[k / 4] ?? 0)

		for (let side = 0; side < 4; side++) {
			const value = Math.round((layer.margins[k + side] ?? 0) * EMU_PER_PX)

			margins[side] = first || margins[side] === value ? value : undefined
		}

		anchor = first || anchor === text.anchor ? text.anchor : undefined
		direction = first || direction === text.direction ? text.direction : undefined
		first = false
	}

	return { anchor, direction, marL: margins[0], marT: margins[1], marR: margins[2], marB: margins[3] }
}

const ANCHOR_BUTTONS: readonly { readonly anchor: "t" | "ctr" | "b"; readonly label: PreviewKey; readonly icon: LucideIcon }[] = [
	{ anchor: "t", label: "previewPptxTableAlignTop", icon: AlignVerticalJustifyStartIcon },
	{ anchor: "ctr", label: "previewPptxTableAlignMiddle", icon: AlignVerticalJustifyCenterIcon },
	{ anchor: "b", label: "previewPptxTableAlignBottom", icon: AlignVerticalJustifyEndIcon }
]

const DIRECTIONS: readonly { readonly vert: "horz" | "vert" | "vert270"; readonly label: PreviewKey }[] = [
	{ vert: "horz", label: "previewPptxTableTextHorizontal" },
	{ vert: "vert", label: "previewPptxTableTextRotate90" },
	{ vert: "vert270", label: "previewPptxTableTextRotate270" }
]

const MARGIN_LABELS: Readonly<Record<(typeof CELL_MARGIN_PRESETS)[number]["id"], PreviewKey>> = {
	normal: "previewPptxTableMarginsNormal",
	none: "previewPptxTableMarginsNone",
	narrow: "previewPptxTableMarginsNarrow",
	wide: "previewPptxTableMarginsWide"
}

type MarginSide = "marL" | "marR" | "marT" | "marB"

// The largest margin the dialog takes (EMU, 10 cm).
const MAX_MARGIN = 3_600_000

// A typed margin as EMU; undefined when it is no length within [0, MAX_MARGIN], null when left empty (the side
// kept as it is). The maximum as the dialog shows it (rounded, in inches up) is taken as the maximum.
function typedMargin(text: string, unit: DocxLengthUnit): number | null | undefined {
	if (text.trim() === "") return null

	const twips = toTwips(text, unit)

	if (!Number.isFinite(twips)) return undefined

	const emu = Math.round(twips * 635)

	if (emu < 0 || fromTwips(emu / 635, unit) > fromTwips(MAX_MARGIN / 635, unit)) return undefined

	return Math.min(emu, MAX_MARGIN)
}

function shownMargin(emu: number | undefined, unit: DocxLengthUnit): string {
	return emu === undefined ? "" : String(fromTwips(emu / 635, unit))
}

function MarginField({
	label,
	unit,
	value,
	onChange
}: {
	label: string
	unit: DocxLengthUnit
	value: string
	onChange: (value: string) => void
}) {
	const { t } = useTranslation("preview")
	const id = useId()
	const invalid = typedMargin(value, unit) === undefined

	return (
		<Field data-invalid={invalid}>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				inputMode="decimal"
				value={value}
				aria-invalid={invalid}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
			{invalid ? <FieldError>{t("previewPptxValueRange", { min: 0, max: fromTwips(MAX_MARGIN / 635, unit) })}</FieldError> : null}
		</Field>
	)
}

// Custom margins: the selected cells' four margins, a side left empty (cells that differ) kept as each has it.
function CellMarginsDialog({
	current,
	unit,
	apply,
	onClose
}: {
	current: Readonly<Record<MarginSide, number | undefined>>
	unit: DocxLengthUnit
	apply: (props: TableCellProps) => void
	onClose: () => void
}) {
	const { t } = useTranslation("preview")
	const [texts, setTexts] = useState({
		marL: shownMargin(current.marL, unit),
		marR: shownMargin(current.marR, unit),
		marT: shownMargin(current.marT, unit),
		marB: shownMargin(current.marB, unit)
	})
	const values = {
		marL: typedMargin(texts.marL, unit),
		marR: typedMargin(texts.marR, unit),
		marT: typedMargin(texts.marT, unit),
		marB: typedMargin(texts.marB, unit)
	}
	const valid = Object.values(values).every(value => value !== undefined)
	const field = (side: MarginSide, label: string) => (
		<MarginField
			label={label}
			unit={unit}
			value={texts[side]}
			onChange={value => {
				setTexts(previous => ({ ...previous, [side]: value }))
			}}
		/>
	)

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewPptxTableCellMargins")}
			description={t("previewPptxTableMarginsDescription")}
			submitLabel={t("previewPptxObjectsApply")}
			cancelLabel={t("previewPptxInsertCancel")}
			canSubmit={valid}
			onOpenChange={open => {
				if (!open) onClose()
			}}
			onSubmit={event => {
				event.preventDefault()

				const props: Partial<Record<MarginSide, number>> = {}

				for (const side of ["marL", "marR", "marT", "marB"] as const) {
					const value = values[side]

					// A side typed as it was (shown rounded) keeps its exact value.
					if (typeof value === "number" && texts[side] !== shownMargin(current[side], unit)) props[side] = value
				}

				if (Object.keys(props).length > 0) apply(props)

				onClose()
			}}
		>
			<div className="grid grid-cols-2 gap-3">
				{field("marL", t("previewPptxTableMarginLeft", { unit }))}
				{field("marR", t("previewPptxTableMarginRight", { unit }))}
				{field("marT", t("previewPptxTableMarginTop", { unit }))}
				{field("marB", t("previewPptxTableMarginBottom", { unit }))}
			</div>
		</FormDialog>
	)
}

function AlignmentControls({ editor }: { editor: PresentationRibbonEditor }) {
	const { t } = useTranslation("preview")
	const table = useSelectedTable(editor)
	const cells = useCells(editor, table)
	const direction = useCommandMenuFocus()
	const margins = useCommandMenuFocus()
	const dialog = useRibbonDialog(editor)
	const shared = table === undefined || cells === undefined ? undefined : sharedCellFormat(table, cells)
	const disabled = table === undefined || cells === undefined
	const set = (props: TableCellProps): void => {
		if (table !== undefined && cells !== undefined) void editor.command(cellPropsOp(table.target, table.shape, cells, props))
	}
	const custom = (): void => {
		if (table === undefined || cells === undefined || shared === undefined) return

		const { target, shape } = table
		const unit = lengthUnit(navigator.language)

		dialog.open((live, close) => (
			<CellMarginsDialog
				current={shared}
				unit={unit}
				apply={props => {
					void live.command(cellPropsOp(target, shape, cells, props))
				}}
				onClose={close}
			/>
		))
	}

	return (
		<>
			{ANCHOR_BUTTONS.map(({ anchor, label, icon: Icon }) => (
				<RibbonButton
					key={anchor}
					label={t(label)}
					icon={<Icon />}
					disabled={disabled}
					pressed={shared?.anchor === anchor}
					onClick={() => {
						set({ anchor })
					}}
				/>
			))}
			<DropdownMenu onOpenChange={direction.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxTableTextDirection")}
					icon={<RotateCwSquareIcon />}
					disabled={disabled}
				/>
				<DropdownMenuContent
					finalFocus={direction.finalFocus}
					data-preview-surface
				>
					<DropdownMenuRadioGroup
						value={shared?.direction ?? ""}
						onValueChange={(value: string) => {
							direction.kept()

							const chosen = DIRECTIONS.find(each => each.vert === value)

							if (chosen !== undefined) set({ vert: chosen.vert })
						}}
					>
						{DIRECTIONS.map(each => (
							<DropdownMenuRadioItem
								key={each.vert}
								value={each.vert}
							>
								{t(each.label)}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu onOpenChange={margins.opened}>
				<RibbonMenuTrigger
					label={t("previewPptxTableCellMargins")}
					icon={<SquareDashedIcon />}
					disabled={disabled}
				/>
				<DropdownMenuContent
					finalFocus={margins.finalFocus}
					data-preview-surface
				>
					{CELL_MARGIN_PRESETS.map(({ id, ...props }) => (
						<DropdownMenuCheckboxItem
							key={id}
							checked={
								shared !== undefined &&
								shared.marL === props.marL &&
								shared.marR === props.marR &&
								shared.marT === props.marT &&
								shared.marB === props.marB
							}
							onClick={() => {
								margins.kept()
								set(props)
							}}
						>
							{t(MARGIN_LABELS[id])}
						</DropdownMenuCheckboxItem>
					))}
					<DropdownMenuSeparator />
					<DropdownMenuItem
						onClick={() => {
							margins.ran()
							custom()
						}}
					>
						{t("previewPptxTableMarginsCustom")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{dialog.view}
		</>
	)
}

export const tableGroups: PresentationGroups = context => {
	const editor = context.editor

	if (editor === undefined || !context.editable) return []

	const t = context.t

	return [
		{
			id: "rowsColumns",
			label: t("previewPptxTableRowsColumns", { ns: "preview" }),
			icon: BetweenHorizontalEndIcon,
			width: 4 * BUTTON + MENU,
			priority: 5,
			content: <RowsColumnsControls editor={editor} />
		},
		{
			id: "merge",
			label: t("previewPptxTableMerge", { ns: "preview" }),
			icon: TableCellsMergeIcon,
			width: 2 * BUTTON,
			priority: 4,
			content: <MergeControls editor={editor} />
		},
		{
			id: "cellSize",
			label: t("previewPptxTableCellSize", { ns: "preview" }),
			icon: UnfoldVerticalIcon,
			width: 2 * BUTTON,
			priority: 2,
			content: <SizeControls editor={editor} />
		},
		{
			id: "styles",
			label: t("previewPptxTableStyles", { ns: "preview" }),
			icon: TableIcon,
			width: 2 * MENU + BUTTON,
			priority: 3,
			content: (
				<>
					<StylesMenu editor={editor} />
					<OptionsMenu editor={editor} />
					<ShadingControl editor={editor} />
				</>
			)
		},
		{
			id: "drawBorders",
			label: t("previewPptxTableDrawBorders", { ns: "preview" }),
			icon: Grid2x2Icon,
			width: 2 * MENU + BUTTON,
			priority: 3,
			content: <BordersControls editor={editor} />
		},
		{
			id: "alignment",
			label: t("previewPptxTableAlignment", { ns: "preview" }),
			icon: AlignVerticalJustifyCenterIcon,
			width: 3 * BUTTON + 2 * MENU,
			priority: 2,
			content: <AlignmentControls editor={editor} />
		}
	]
}
