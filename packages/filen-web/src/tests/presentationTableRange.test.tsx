// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type Xfrm } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection, createTextEditing, type ShapeSelection, type TextEditController } from "@filen/office/react/presentation"
import { Schema } from "prosemirror-model"
import { EditorState, TextSelection } from "prosemirror-state"
import { PresentationTableRange, rangeStoreOf, tableCellAt, tableGroups } from "@/features/presentation/components/ribbon/table"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// Cell ranges in a selected table: Shift+press on a cell selects from the first cell to it, dragging on extends it, a
// plain press clears it; from the keyboard Shift+arrow at the edge of an open cell's text selects cells, inside its text
// it is the text's; Merge and Split act on the range, and Split splits any one merged cell back, one spanning the
// whole table too.

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const EMU = 9525
const ref = slideRef(256)
const FRAME: Xfrm = { x: 0, y: 0, cx: 300 * EMU, cy: 200 * EMU, rot: 0, flipH: false, flipV: false }
const INFO = {
	format: "pptx",
	slides: [{ ref, hidden: false }],
	size: { cx: 960 * EMU, cy: 540 * EMU },
	editable: true
} as unknown as OpenInfo

// A 2 × 3 table of 100 × 100 px cells with its corner at `at`; `areas` row, col, rows, cols per origin cell.
function renderOf(areas: readonly number[], rtl = false, at = { x: 0, y: 0 }): SlideRender {
	const layer = {
		shape: { slide: ref, id: 4 },
		role: "table",
		drawing: {},
		matrix: [1, 0, 0, 1, at.x, at.y],
		box: { id: 4, xfrm: FRAME },
		table: {
			columnEdges: [0, 100, 200, 300],
			rowEdges: [0, 100, 200],
			areas: Int32Array.from(areas),
			textBoxes: [],
			flags: rtl ? { rtl: true } : {}
		}
	} as unknown as SlideLayer

	return {
		ref,
		index: 0,
		revision: 1,
		hidden: false,
		background: {},
		layers: [layer],
		notesText: "",
		animated: false
	} as unknown as SlideRender
}

// A plain shape's layer.
function shapeLayer(id: number, xfrm: Xfrm): SlideLayer {
	return {
		shape: { slide: ref, id },
		role: "shape",
		drawing: {},
		matrix: [1, 0, 0, 1, xfrm.x / EMU, xfrm.y / EMU],
		box: { id, xfrm }
	} as unknown as SlideLayer
}

const PLAIN = [0, 0, 1, 1, 0, 1, 1, 1, 0, 2, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1]

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } })

// A cell (A1 unless `row` and `col` say otherwise) open in the text editor, holding "Cell" with the caret at `caret` (a document
// position), its paragraph right to left when `rtl`.
function openCell(
	caret: number,
	{ rtl = false, row = 0, col = 0 }: { rtl?: boolean; row?: number; col?: number } = {}
): TextEditController {
	const doc = schema.node("doc", null, [schema.node("paragraph", null, [schema.text("Cell")])])
	const state = EditorState.create({ doc, selection: TextSelection.create(doc, caret) })

	return {
		shape: { slide: ref, id: 4, cell: { row, col } },
		state,
		rtl,
		subscribe: () => () => undefined
	} as unknown as TextEditController
}

function mount(
	areas: readonly number[],
	open?: TextEditController,
	rtl = false,
	at?: { x: number; y: number },
	shown: (render: SlideRender) => SlideRender = render => render
) {
	const selection = createShapeSelection()
	const text = createTextEditing()
	const ops: DeckOp[] = []

	selection.show(ref)
	selection.set([4])

	if (open !== undefined) text.set(open)

	const editor: PresentationRibbonEditor = {
		info: INFO,
		render: shown(renderOf(areas, rtl, at)),
		selection,
		text,
		session: {} as never,
		command: (op: DeckOp): Promise<CommandResult> => {
			ops.push(op)

			return Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
	}
	const groups = tableGroups({ editor, editable: true, t: i18n.getFixedT("en", "preview") } as never)
	const merge = groups.find(group => group.id === "merge")?.content
	const lines = groups.find(group => group.id === "rowsColumns")?.content
	const view = render(
		<>
			<div data-testid="slide">
				<PresentationTableRange
					editor={editor}
					scale={1}
				/>
			</div>
			{merge}
			{lines}
		</>
	)

	return { ops, view, slide: screen.getByTestId("slide"), selection }
}

const button = (name: string) => screen.getByRole("button", { name })

afterEach(() => {
	cleanup()
})

describe("presentation table cell ranges", () => {
	it("selects a range by Shift+press and drag, merges it, and a plain press clears it", async () => {
		const { ops, slide } = mount(PLAIN)

		act(() => {
			fireEvent.pointerDown(slide, { clientX: 50, clientY: 50, shiftKey: true, pointerId: 1, button: 0 })
			fireEvent.pointerMove(slide, { clientX: 150, clientY: 150, pointerId: 1 })
			fireEvent.pointerUp(slide, { clientX: 150, clientY: 150, pointerId: 1 })
		})

		expect(screen.getByText("2 × 2 cells selected")).toBeDefined()
		expect(button("Split cells").hasAttribute("disabled")).toBe(true)

		await act(async () => {
			fireEvent.click(button("Merge cells"))
			await Promise.resolve()
		})

		expect(ops).toEqual([
			{ family: "table", kind: "merge", target: { slide: ref, id: 4 }, range: { row: 0, col: 0, rows: 2, cols: 2 } }
		])

		act(() => {
			fireEvent.pointerDown(slide, { clientX: 250, clientY: 50, pointerId: 2, button: 0 })
		})

		expect(screen.queryByText("2 × 2 cells selected")).toBeNull()
	})

	it("leaves Shift+press above or left of the table to the shapes there", () => {
		const { slide, selection } = mount(PLAIN, undefined, false, { x: 200, y: 150 })
		const store = rangeStoreOf(selection)

		for (const at of [
			{ clientX: 250, clientY: 50 },
			{ clientX: 100, clientY: 200 },
			{ clientX: 190, clientY: 140 }
		]) {
			let left = false

			act(() => {
				left = fireEvent.pointerDown(slide, { ...at, shiftKey: true, pointerId: 1, button: 0 })
			})

			expect(left).toBe(true)
			expect(store.get()).toBeUndefined()
		}
	})

	// A press's point, and whether the range layer left it to the layers below with no cells selected.
	const passes = (slide: HTMLElement, selection: ShapeSelection, x: number, y: number, pointerType = "mouse"): boolean => {
		const left = fireEvent.pointerDown(slide, { clientX: x, clientY: y, shiftKey: true, pointerId: 1, button: 0, pointerType })

		fireEvent.pointerUp(slide, { clientX: x, clientY: y, pointerId: 1 })

		const none = rangeStoreOf(selection).get() === undefined

		act(() => {
			rangeStoreOf(selection).set(undefined)
		})

		return left && none
	}

	it("leaves Shift+press on a handle of the table to the resize", () => {
		const { slide, selection } = mount(PLAIN)

		// Inside the table: its bottom right corner, its right side's handle, its top left corner.
		expect(passes(slide, selection, 297, 197)).toBe(true)
		expect(passes(slide, selection, 296, 100)).toBe(true)
		expect(passes(slide, selection, 0, 0)).toBe(true)
		// Past the handle's reach, a finger's being twice as far.
		expect(passes(slide, selection, 288, 188)).toBe(false)
		expect(passes(slide, selection, 291, 191)).toBe(false)
		expect(passes(slide, selection, 291, 191, "touch")).toBe(true)
	})

	it("leaves Shift+press on a shape over the table to the selection, and takes one on a shape behind it", () => {
		const box: Xfrm = { ...FRAME, x: 120 * EMU, y: 20 * EMU, cx: 60 * EMU, cy: 60 * EMU }
		const over = mount(PLAIN, undefined, false, undefined, render => ({ ...render, layers: [...render.layers, shapeLayer(9, box)] }))

		expect(passes(over.slide, over.selection, 150, 50)).toBe(true)
		expect(passes(over.slide, over.selection, 50, 50)).toBe(false)
		over.view.unmount()

		// The table's rows grew past its frame, over a shape behind it: the frame's own box ends above the press.
		const page: Xfrm = { ...FRAME, cx: 960 * EMU, cy: 540 * EMU }
		const behind = mount(PLAIN, undefined, false, undefined, render => ({
			...render,
			layers: [shapeLayer(9, page), ...render.layers.map(layer => ({ ...layer, box: { id: 4, xfrm: { ...FRAME, cy: 80 * EMU } } }))]
		}))

		expect(passes(behind.slide, behind.selection, 50, 150)).toBe(false)
	})

	it("selects cells of a table in a group, where the press is on the table", () => {
		const { slide, selection } = mount(PLAIN, undefined, false, undefined, render => ({
			...render,
			layers: render.layers.map(
				layer =>
					({
						...layer,
						box: {
							id: 3,
							xfrm: FRAME,
							members: [
								{ id: 4, role: "table", xfrm: FRAME, own: FRAME },
								{ id: 5, role: "shape", xfrm: { ...FRAME, x: 220 * EMU, cx: 60 * EMU, cy: 60 * EMU }, own: FRAME }
							]
						}
					}) as unknown as SlideLayer
			)
		}))

		expect(passes(slide, selection, 50, 50)).toBe(false)
		expect(passes(slide, selection, 250, 30)).toBe(true)
	})

	it("keeps a running range drag over a handle and a shape on the table", () => {
		const box: Xfrm = { ...FRAME, x: 120 * EMU, y: 20 * EMU, cx: 60 * EMU, cy: 60 * EMU }
		const { slide, selection } = mount(PLAIN, undefined, false, undefined, render => ({
			...render,
			layers: [...render.layers, shapeLayer(9, box)]
		}))
		const store = rangeStoreOf(selection)

		act(() => {
			fireEvent.pointerDown(slide, { clientX: 50, clientY: 50, shiftKey: true, pointerId: 1, button: 0 })
			fireEvent.pointerMove(slide, { clientX: 150, clientY: 50, pointerId: 1 })
		})
		expect(store.get()?.range).toEqual({ row: 0, col: 0, rows: 1, cols: 2 })

		act(() => {
			fireEvent.pointerMove(slide, { clientX: 298, clientY: 198, pointerId: 1 })
		})
		expect(store.get()?.range).toEqual({ row: 0, col: 0, rows: 2, cols: 3 })
	})

	it("follows a range drag past the table's edges along the cells there", () => {
		const { slide, selection } = mount(PLAIN, undefined, false, { x: 200, y: 150 })
		const store = rangeStoreOf(selection)
		const drag = (clientX: number, clientY: number): unknown => {
			act(() => {
				fireEvent.pointerMove(slide, { clientX, clientY, pointerId: 1 })
			})

			return store.get()?.range
		}

		act(() => {
			fireEvent.pointerDown(slide, { clientX: 350, clientY: 200, shiftKey: true, pointerId: 1, button: 0 })
		})

		expect(drag(350, 900)).toEqual({ row: 0, col: 1, rows: 2, cols: 1 })
		expect(drag(900, 200)).toEqual({ row: 0, col: 1, rows: 1, cols: 2 })
		expect(drag(0, 0)).toEqual({ row: 0, col: 0, rows: 1, cols: 2 })
	})

	it.each([false, true])("enters the nearest cell on a press just outside the table (right to left: %s)", rtl => {
		const shown = renderOf(PLAIN, rtl, { x: 200, y: 150 })
		const cell = (x: number, y: number) => tableCellAt(shown, { slide: ref, id: 4 }, { x, y }).cell
		const [left, right] = rtl ? [2, 0] : [0, 2]

		expect(cell(198, 200)).toEqual({ row: 0, col: left })
		expect(cell(502, 200)).toEqual({ row: 0, col: right })
		expect(cell(350, 148)).toEqual({ row: 0, col: 1 })
		expect(cell(350, 352)).toEqual({ row: 1, col: 1 })
		expect(cell(200, 150)).toEqual({ row: 0, col: left })
	})

	it("notifies the range's subscribers only when a drag reaches another cell", () => {
		const { slide, selection } = mount(PLAIN)
		const store = rangeStoreOf(selection)
		let notified = 0
		const unsubscribe = store.subscribe(() => {
			notified++
		})

		act(() => {
			fireEvent.pointerDown(slide, { clientX: 50, clientY: 50, shiftKey: true, pointerId: 1, button: 0 })
		})

		const first = store.get()

		expect(notified).toBe(1)

		// Moves within the pressed cell set nothing new.
		act(() => {
			fireEvent.pointerMove(slide, { clientX: 60, clientY: 60, pointerId: 1 })
			fireEvent.pointerMove(slide, { clientX: 70, clientY: 40, pointerId: 1 })
		})

		expect(notified).toBe(1)
		expect(store.get()).toBe(first)

		act(() => {
			fireEvent.pointerMove(slide, { clientX: 150, clientY: 50, pointerId: 1 })
			fireEvent.pointerMove(slide, { clientX: 160, clientY: 60, pointerId: 1 })
			fireEvent.pointerUp(slide, { clientX: 160, clientY: 60, pointerId: 1 })
		})

		expect(notified).toBe(2)
		expect(store.get()?.range).toEqual({ row: 0, col: 0, rows: 1, cols: 2 })
		unsubscribe()
	})

	it("selects cells by Shift+arrow from the end of an open cell's text, and merges them", async () => {
		const { ops, slide } = mount(PLAIN, openCell(5))

		expect(button("Merge cells").hasAttribute("disabled")).toBe(true)

		const pressed = fireEvent.keyDown(slide, { key: "ArrowRight", shiftKey: true })

		expect(pressed).toBe(false)
		expect(screen.getByText("1 × 2 cells selected")).toBeDefined()

		act(() => {
			fireEvent.keyDown(slide, { key: "ArrowDown", shiftKey: true })
		})

		expect(screen.getByText("2 × 2 cells selected")).toBeDefined()

		act(() => {
			fireEvent.keyDown(slide, { key: "ArrowUp", shiftKey: true })
		})

		expect(screen.getByText("1 × 2 cells selected")).toBeDefined()

		await act(async () => {
			fireEvent.click(button("Merge cells"))
			await Promise.resolve()
		})

		expect(ops).toEqual([
			{ family: "table", kind: "merge", target: { slide: ref, id: 4 }, range: { row: 0, col: 0, rows: 1, cols: 2 } }
		])

		act(() => {
			fireEvent.keyDown(slide, { key: "Escape" })
		})

		expect(screen.queryByText("1 × 2 cells selected")).toBeNull()
	})

	it("leaves Shift+arrow inside an open cell's text to the text, and a plain arrow clears a range", () => {
		const { slide } = mount(PLAIN, openCell(3))

		expect(fireEvent.keyDown(slide, { key: "ArrowRight", shiftKey: true })).toBe(true)
		expect(screen.queryByText(/cells selected/)).toBeNull()

		act(() => {
			fireEvent.keyDown(slide, { key: "ArrowLeft", shiftKey: true })
		})

		expect(screen.queryByText(/cells selected/)).toBeNull()

		act(() => {
			fireEvent.pointerDown(slide, { clientX: 150, clientY: 50, shiftKey: true, pointerId: 1, button: 0 })
			fireEvent.pointerUp(slide, { clientX: 150, clientY: 50, pointerId: 1 })
		})

		expect(screen.getByText("1 × 2 cells selected")).toBeDefined()

		act(() => {
			fireEvent.keyDown(slide, { key: "ArrowRight" })
		})

		expect(screen.queryByText(/cells selected/)).toBeNull()
	})

	it("mirrors Left and Right at the edge of a right-to-left paragraph", () => {
		const { slide } = mount(PLAIN, openCell(5, { rtl: true, col: 1 }))

		// The caret is at the text's end: Shift+ArrowRight selects the last character there.
		expect(fireEvent.keyDown(slide, { key: "ArrowRight", shiftKey: true })).toBe(true)
		expect(screen.queryByText(/cells selected/)).toBeNull()

		let pressed = true

		act(() => {
			pressed = fireEvent.keyDown(slide, { key: "ArrowLeft", shiftKey: true })
		})

		expect(pressed).toBe(false)
		expect(screen.getByText("1 × 2 cells selected")).toBeDefined()
	})

	it("moves to the visually adjacent cell in a right-to-left table", async () => {
		const { ops, slide } = mount(PLAIN, openCell(5, { col: 1 }), true)

		act(() => {
			fireEvent.keyDown(slide, { key: "ArrowRight", shiftKey: true })
		})

		expect(screen.getByText("1 × 2 cells selected")).toBeDefined()

		await act(async () => {
			fireEvent.click(button("Merge cells"))
			await Promise.resolve()
		})

		expect(ops).toEqual([
			{ family: "table", kind: "merge", target: { slide: ref, id: 4 }, range: { row: 0, col: 0, rows: 1, cols: 2 } }
		])
	})

	it.each([
		[false, 1, 2],
		[true, 2, 1]
	])("inserts a column on the side the command names (right to left: %s)", async (rtl, left, right) => {
		const { ops } = mount(PLAIN, openCell(5, { col: 1 }), rtl)

		await act(async () => {
			fireEvent.click(button("Insert left"))
			fireEvent.click(button("Insert right"))
			await Promise.resolve()
		})

		// The column before the selected one is formatted like it too.
		const insert = (at: number): unknown => ({
			family: "table",
			kind: "insertColumns",
			target: { slide: ref, id: 4 },
			at,
			count: 1,
			...(at === 1 ? { like: 1 } : {})
		})

		expect(ops).toEqual([insert(left), insert(right)])
	})

	it("takes a cell or a range whose rows are gone for the nearest cell left, never for the whole table", async () => {
		const target = { slide: ref, id: 4 }
		const deleteRows = async (): Promise<void> => {
			fireEvent.click(button("Delete"))
			await act(async () => {
				fireEvent.click(await screen.findByRole("menuitem", { name: "Delete rows" }))
			})
		}
		const open = mount(PLAIN, openCell(1, { row: 2, col: 1 }))

		await deleteRows()
		expect(open.ops).toEqual([{ family: "table", kind: "deleteRows", target, at: 1, count: 1 }])
		cleanup()

		const ranged = mount(PLAIN)
		const last = { row: 2, col: 0, rows: 1, cols: 3 }

		act(() => {
			rangeStoreOf(ranged.selection).set({ table: target, anchor: last, head: last, range: last })
		})
		await deleteRows()
		expect(ranged.ops).toEqual([{ family: "table", kind: "deleteRows", target, at: 1, count: 1 }])
	})

	it("deletes the rows of a selected range once: the first of its cells is selected then, or the open cell", async () => {
		const target = { slide: ref, id: 4 }
		const FOUR_ROWS = [0, 1, 2, 3].flatMap(row => [row, 0, 1, 1, row, 1, 1, 1, row, 2, 1, 1])
		const top = { row: 0, col: 1, rows: 2, cols: 2 }
		const cell = { row: 0, col: 1, rows: 1, cols: 1 }
		const rowEdges = [0, 50, 100, 150, 200]
		const fourRows = (render: SlideRender): SlideRender => ({
			...render,
			layers: render.layers.map(layer => (layer.table === undefined ? layer : { ...layer, table: { ...layer.table, rowEdges } }))
		})
		const deleteLines = async (which: string): Promise<void> => {
			fireEvent.click(button("Delete"))
			await act(async () => {
				fireEvent.click(await screen.findByRole("menuitem", { name: which }))
			})
		}
		const select = (selection: ShapeSelection): void => {
			act(() => {
				rangeStoreOf(selection).set({ table: target, anchor: top, head: top, range: top })
			})
		}

		for (const [which, kind, at] of [
			["Delete rows", "deleteRows", 0],
			["Delete columns", "deleteColumns", 1]
		] as const) {
			const { ops, selection } = mount(FOUR_ROWS, undefined, false, undefined, fourRows)

			select(selection)
			await deleteLines(which)
			expect(ops).toEqual([{ family: "table", kind, target, at, count: 2 }])
			expect(rangeStoreOf(selection).get()).toEqual({ table: target, anchor: cell, head: cell, range: cell })
			await deleteLines(which)
			expect(ops[1]).toEqual({ family: "table", kind, target, at, count: 1 })
			cleanup()
		}

		const open = mount(FOUR_ROWS, openCell(1, { row: 3, col: 0 }), false, undefined, fourRows)

		select(open.selection)
		await deleteLines("Delete rows")
		expect(rangeStoreOf(open.selection).get()).toBeUndefined()
	})

	it("shows and extends the cell that stands for a range whose rows are gone", () => {
		const { slide, selection } = mount(PLAIN)
		const store = rangeStoreOf(selection)
		const table = { slide: ref, id: 4 }
		const last = { row: 2, col: 1, rows: 1, cols: 2 }
		const cell = { row: 1, col: 1, rows: 1, cols: 1 }

		act(() => {
			store.set({ table, anchor: last, head: last, range: last })
		})

		expect(screen.getByText("1 × 1 cells selected")).toBeDefined()
		expect(slide.querySelector<HTMLElement>(".bg-primary\\/20")?.style.cssText).toMatch(
			/left: 100px; top: 100px; width: 100px; height: 100px/
		)
		// Held as that cell: rows inserted later do not bring the old range back.
		expect(store.get()).toEqual({ table, anchor: cell, head: cell, range: cell })

		act(() => {
			fireEvent.keyDown(slide, { key: "ArrowUp", shiftKey: true })
		})

		expect(store.get()?.range).toEqual({ row: 0, col: 1, rows: 2, cols: 1 })
	})

	it("leaves a range whose rows are gone to the open cell", async () => {
		const { ops, selection } = mount(PLAIN, openCell(1, { row: 1, col: 2 }))
		const table = { slide: ref, id: 4 }
		const last = { row: 1, col: 0, rows: 2, cols: 3 }

		act(() => {
			rangeStoreOf(selection).set({ table, anchor: last, head: last, range: last })
		})

		expect(rangeStoreOf(selection).get()).toBeUndefined()
		expect(screen.queryByText(/cells selected/)).toBeNull()

		await act(async () => {
			fireEvent.click(button("Insert right"))
			await Promise.resolve()
		})

		expect(ops).toEqual([{ family: "table", kind: "insertColumns", target: table, at: 3, count: 1 }])
	})

	it("splits a merged cell spanning the whole table", async () => {
		const { ops } = mount([0, 0, 2, 3])

		expect(button("Split cells").hasAttribute("disabled")).toBe(false)

		await act(async () => {
			fireEvent.click(button("Split cells"))
			await Promise.resolve()
		})

		expect(ops).toEqual([{ family: "table", kind: "split", target: { slide: ref, id: 4 }, row: 0, col: 0 }])
	})
})
