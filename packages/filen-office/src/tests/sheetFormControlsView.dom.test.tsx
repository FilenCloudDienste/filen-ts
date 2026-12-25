// @vitest-environment happy-dom

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { DrawingAnchor } from "../core/xlsx/drawings/anchor"
import type { SheetFormControl, SheetFormControlValue } from "../core/xlsx/controls/feature"
import type { SheetDrawingObject } from "../core/xlsx/drawings/feature"
import { SheetFormControls, type SheetFormControlsProps } from "../react/sheet/drawings/SheetFormControls"
import { AxisFlag, TILE_COLS, type SheetAxisLayout, type SheetLayout, type SheetRange, type SheetRenderStyle } from "../core/sheet/protocol"
import { createGridAxis } from "../react/sheet/axis"
import type { SheetGridModel } from "../react/sheet/model"
import type { SheetGridHandle } from "../react/sheet/SheetGrid"
import { gridView } from "../react/sheet/view"

// Form controls drawn over the grid: a group box or label passes presses through except on its frame and text, and
// lies under the controls it frames; a list draws only the rows in view; one across a split window's divide shows in
// both panes. Selected ones are moved and resized; operated ones take the keys, the wheel and a finger as they need.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

let root: Root | null = null

afterEach(() => {
	if (root !== null) act(() => root?.unmount())
	root = null
	document.body.replaceChildren()
})

const ANCHOR = {
	mode: "twoCell" as const,
	editAs: "twoCell" as const,
	from: { row: 0, col: 0, rowOff: 0, colOff: 0 },
	to: { row: 4, col: 3, rowOff: 0, colOff: 0 }
}

function control(key: number, kind: SheetFormControl["kind"], text = ""): SheetFormControl {
	return {
		key,
		stamp: `${String(key)}:0`,
		kind,
		anchor: ANCHOR,
		text,
		link: null,
		range: null,
		min: 0,
		max: 100,
		step: 1,
		page: 10,
		horizontal: false,
		lines: 8,
		multi: false,
		flat: false,
		macro: null,
		group: -1
	}
}

function flatAxis(defaultSize: number): SheetAxisLayout {
	return { defaultSize, indices: new Uint32Array(), sizes: new Float32Array(), styles: new Uint32Array(), flags: new Uint16Array() }
}

type PlacedModel = Pick<SheetGridModel, "axes" | "layout" | "cellsVersion" | "entry" | "merges" | "style" | "tileHeld"> & {
	tiles: Pick<SheetGridModel["tiles"], "peek">
}

// What the controls read of the cells under them: none with a look of its own.
const PLAIN_CELLS: Omit<PlacedModel, "axes" | "layout"> = {
	cellsVersion: () => 0,
	entry: () => null,
	merges: () => [],
	style: () => ({}),
	tileHeld: () => false,
	tiles: { peek: () => undefined }
}

// A grid of 64 × 20 px cells, 800 × 600 px in view, scrolled to `top`.
function placedGrid(top = 0): { grid: PlacedModel; handle: { current: SheetGridHandle } } {
	const flat = { cols: createGridAxis(flatAxis(64), 50, 1), rows: createGridAxis(flatAxis(20), 100_000, 1), scale: 1 }
	const layout = {
		headings: true,
		rightToLeft: false,
		rows: flatAxis(20),
		cols: flatAxis(64),
		pane: null,
		split: null
	} as unknown as SheetLayout
	const view = gridView(flat, layout, { top, left: 0 }, 800, 600)

	return {
		grid: { ...PLAIN_CELLS, axes: () => flat as unknown as ReturnType<SheetGridModel["axes"]>, layout: () => layout },
		handle: { current: { onFrame: () => () => undefined, renderer: { currentView: () => view } } as unknown as SheetGridHandle }
	}
}

function render(
	controls: readonly SheetFormControl[],
	values: ReadonlyMap<number, SheetFormControlValue> = new Map(),
	more: Partial<SheetFormControlsProps> = {}
): HTMLElement {
	const container = document.createElement("div")
	const { grid, handle } = placedGrid()

	document.body.append(container)
	root = createRoot(container)
	act(() => {
		root?.render(
			<SheetFormControls
				grid={grid as SheetGridModel}
				handle={handle}
				sheet={0}
				controls={{ controls }}
				values={values}
				usable
				editable
				selected={null}
				onChange={() => undefined}
				onSelect={() => undefined}
				onMove={() => Promise.resolve(true)}
				onDelete={() => undefined}
				label={entry => entry.kind}
				{...more}
			/>
		)
	})

	return container
}

function wrapper(container: HTMLElement, key: number): HTMLElement {
	const found = container.querySelector<HTMLElement>(`[data-control-key="${String(key)}"]`)

	if (found === null) throw new Error(`no control ${String(key)}`)

	return found
}

describe("form controls view", () => {
	it("runs a button's macro on a click, Enter or Space only while macros may run, and never a button without one", () => {
		const pressed: string[] = []
		const withMacro = { ...control(0, "button", "Run"), macro: "[0]!Fill" }
		const without = control(1, "button", "Nothing")
		const container = render([withMacro, without], new Map(), {
			onMacroPress: (entry, element) => {
				pressed.push(`${String(entry.key)}:${element.getAttribute("role") ?? ""}`)
			}
		})
		const button = wrapper(container, 0).querySelector<HTMLElement>('[role="button"]')
		const plain = wrapper(container, 1).querySelector<HTMLElement>('[role="button"]')

		expect(button?.getAttribute("aria-disabled")).toBe("false")
		expect(plain?.getAttribute("aria-disabled")).toBe("true")
		act(() => {
			button?.click()
			plain?.click()
			button?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
			button?.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }))
			button?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true }))
		})
		expect(pressed).toEqual(["0:button", "0:button", "0:button"])
		act(() => root?.unmount())
		root = null
		document.body.replaceChildren()

		// Macros not enabled: the button runs nothing, as before.
		const off = render([withMacro])

		expect(wrapper(off, 0).querySelector('[role="button"]')?.getAttribute("aria-disabled")).toBe("true")
	})

	it("lets presses inside a group box or label through to what lies under it, and draws them under the other controls", () => {
		const container = render([control(0, "optionButton", "One"), control(1, "groupBox", "Pick"), control(2, "label", "Name")])

		expect(wrapper(container, 0).style.pointerEvents).toBe("auto")
		expect(wrapper(container, 1).style.pointerEvents).toBe("none")
		expect(wrapper(container, 2).style.pointerEvents).toBe("none")
		// The caption and the label's text still take presses.
		expect(wrapper(container, 1).querySelector<HTMLElement>("span")?.style.pointerEvents).toBe("auto")
		expect(wrapper(container, 2).querySelector<HTMLElement>("span")?.style.pointerEvents).toBe("auto")

		const order = [...container.querySelectorAll<HTMLElement>("[data-control-key]")].map(element =>
			element.getAttribute("data-control-key")
		)

		expect(order).toEqual(["1", "2", "0"])
	})

	it("keeps a label with no visible text reachable on its whole box", () => {
		const container = render([control(0, "label", ""), control(1, "label", "  ")])

		for (const key of [0, 1]) expect(wrapper(container, key).querySelector<HTMLElement>("div")?.style.pointerEvents).toBe("auto")
	})

	it("draws only the rows of a long list in view", () => {
		const items = Array.from({ length: 30_000 }, (_, k) => `Item ${String(k + 1)}`)
		const container = render([control(0, "listBox")], new Map([[0, { key: 0, value: 1, items }]]))
		const options = container.querySelectorAll('[role="option"]')

		expect(options.length).toBeGreaterThan(0)
		expect(options.length).toBeLessThan(100)
		expect(options[0]?.getAttribute("aria-setsize")).toBe("30000")
	})

	it("mounts only the controls on screen or near it, and the selected one wherever it is", () => {
		// A check box on every row of a long checklist.
		const list = Array.from({ length: 5_000 }, (_, row) => ({
			...control(row, "checkBox", `Row ${String(row + 1)}`),
			anchor: { ...ANCHOR, from: { ...ANCHOR.from, row }, to: { ...ANCHOR.to, row: row + 1 } }
		}))
		const container = render(list, new Map(), { selected: 4_000 })
		const keys = [...container.querySelectorAll<HTMLElement>("[data-control-key]")].map(element =>
			Number(element.getAttribute("data-control-key"))
		)

		// 600 px of 20 px rows in view, and half a view more either way.
		expect(keys.length).toBeLessThan(80)
		expect(keys).toContain(0)
		expect(keys).toContain(4_000)
		expect(keys).not.toContain(1_000)
		expect(wrapper(container, 0).parentElement?.style.visibility).toBe("visible")
	})

	it("draws a control across a split in both panes, the copy clipped to its pane and out of the tab order", () => {
		const flat = { cols: createGridAxis(flatAxis(64), 50, 1), rows: createGridAxis(flatAxis(20), 100, 1), scale: 1 }
		const layout = {
			headings: true,
			rightToLeft: false,
			rows: flatAxis(20),
			cols: flatAxis(64),
			pane: null,
			split: { x: 0, y: 120, firstRow: 0, firstCol: 0, topRow: 6, leftCol: 0 }
		} as unknown as SheetLayout
		// The lower pane scrolled to row 10.
		const view = gridView(flat, layout, { top: 200, left: 0 }, 800, 600)
		const grid: PlacedModel = {
			...PLAIN_CELLS,
			axes: () => flat as unknown as ReturnType<SheetGridModel["axes"]>,
			layout: () => layout
		}
		const handle = { current: { onFrame: () => () => undefined, renderer: { currentView: () => view } } as unknown as SheetGridHandle }
		const crossing = {
			...control(0, "checkBox", "On"),
			anchor: { ...ANCHOR, from: { ...ANCHOR.from, row: 2 }, to: { ...ANCHOR.to, row: 20 } }
		}
		const container = document.createElement("div")

		document.body.append(container)
		root = createRoot(container)
		act(() => {
			root?.render(
				<SheetFormControls
					grid={grid as SheetGridModel}
					handle={handle}
					sheet={0}
					controls={{ controls: [crossing] }}
					values={new Map()}
					usable
					editable
					selected={null}
					onChange={() => undefined}
					onSelect={() => undefined}
					onMove={() => Promise.resolve(true)}
					onDelete={() => undefined}
					label={entry => entry.kind}
				/>
			)
		})

		const echo = container.querySelector<HTMLElement>(".fo-sheet-control-echo")
		const pane = echo?.parentElement

		// The upper pane holds the control (20 px of column header, 120 px tall); the lower one its copy.
		expect(wrapper(container, 0).parentElement?.style.transform).toBe(`translate(${String(view.cols.header)}px, 20px)`)
		expect(wrapper(container, 0).parentElement?.style.height).toBe("120px")
		expect(pane?.style.visibility).toBe("visible")
		expect(pane?.style.transform).toBe(`translate(${String(view.cols.header)}px, 140px)`)
		expect(pane?.style.height).toBe("460px")
		expect(echo?.style.transform).toBe(`translate(0px, ${String(40 - 200)}px)`)
		expect(echo?.getAttribute("aria-hidden")).toBe("true")
		expect(echo?.querySelector<HTMLElement>('[role="checkbox"]')?.tabIndex).toBe(-1)
		expect(wrapper(container, 0).querySelector<HTMLElement>('[role="checkbox"]')?.tabIndex).toBe(0)
	})
})

// A grid whose layout, scroll place, cell looks and undo a test sets, over 64 × 20 px cells in an 800 × 600 px view.
function sheetHarness(
	options: {
		rows?: SheetAxisLayout
		cols?: SheetAxisLayout
		split?: SheetLayout["split"]
		top?: number
		rightToLeft?: boolean
	} = {}
) {
	const state = {
		rows: options.rows ?? flatAxis(20),
		top: options.top ?? 0,
		version: 0,
		canChange: true,
		// Fingers down as the grid's scroller counts them.
		fingers: 0,
		merges: [] as SheetRange[],
		// The first tile's cells with a look of their own.
		looks: [] as { row: number; col: number; style: SheetRenderStyle }[],
		drawings: [] as Pick<SheetDrawingObject, "anchor" | "hidden">[]
	}
	const listeners = new Set<() => void>()
	const scrollBy = vi.fn<(dx: number, dy: number) => void>()
	const focus = vi.fn<() => void>()
	const undo = vi.fn<() => Promise<unknown>>(() => Promise.resolve({ ok: true }))
	const redo = vi.fn<() => Promise<unknown>>(() => Promise.resolve({ ok: true }))
	const cols = options.cols ?? flatAxis(64)
	const axes = () => ({ cols: createGridAxis(cols, 50, 1), rows: createGridAxis(state.rows, 100_000, 1), scale: 1 })
	const layout = () =>
		({
			headings: true,
			rightToLeft: options.rightToLeft ?? false,
			rows: state.rows,
			cols,
			pane: null,
			split: options.split ?? null,
			extensions: { drawings: { part: "", objects: state.drawings } }
		}) as unknown as SheetLayout
	const peek = vi.fn<() => unknown>(() => ({
		count: state.looks.length,
		positions: Uint16Array.from(state.looks, look => look.row * TILE_COLS + look.col),
		styles: Uint32Array.from(state.looks, (_, k) => k + 1),
		flags: new Uint32Array(state.looks.length)
	}))
	const grid = {
		axes,
		layout,
		cellsVersion: () => state.version,
		merges: () => state.merges,
		entry: (_sheet: number, row: number, col: number) => {
			const k = state.looks.findIndex(look => look.row === row && look.col === col)

			return k < 0 ? null : { tile: { styles: [k + 1] }, entry: 0 }
		},
		style: (index: number) => state.looks[index - 1]?.style ?? {},
		tileHeld: () => true,
		tiles: { peek },
		canChange: () => state.canChange,
		undo,
		redo
	} as unknown as SheetGridModel
	const frame = (): void => {
		act(() => {
			for (const listener of listeners) listener()
		})
	}
	const handle = {
		current: {
			onFrame: (listener: () => void) => {
				listeners.add(listener)

				return () => listeners.delete(listener)
			},
			focus,
			renderer: {
				currentView: () => gridView(axes(), layout(), { top: state.top, left: 0 }, 800, 600),
				schedule: () => {
					for (const listener of listeners) listener()
				},
				scrollBy,
				fingersDown: () => state.fingers,
				wheelOver: (event: Pick<WheelEvent, "deltaX" | "deltaY">) => {
					scrollBy(event.deltaX, event.deltaY)
				}
			}
		} as unknown as SheetGridHandle
	}
	const container = document.createElement("div")

	document.body.append(container)
	root = createRoot(container)

	const show = (
		controls: readonly SheetFormControl[],
		more: Partial<SheetFormControlsProps> = {},
		values: ReadonlyMap<number, SheetFormControlValue> = new Map()
	): void => {
		act(() => {
			root?.render(
				<div className="fo-sheet">
					<SheetFormControls
						grid={grid}
						handle={handle}
						sheet={0}
						controls={{ controls }}
						values={values}
						usable
						editable
						selected={null}
						onChange={() => undefined}
						onSelect={() => undefined}
						onMove={() => Promise.resolve(true)}
						onDelete={() => undefined}
						label={entry => entry.kind}
						mac={false}
						{...more}
					/>
				</div>
			)
		})
	}

	return { state, container, show, frame, peek, scrollBy, focus, undo, redo }
}

function pointer(target: Element, type: string, x: number, y: number, more: PointerEventInit = {}): void {
	act(() => {
		target.dispatchEvent(
			new PointerEvent(type, {
				bubbles: true,
				cancelable: true,
				pointerId: 1,
				isPrimary: true,
				pointerType: "mouse",
				button: 0,
				clientX: x,
				clientY: y,
				...more
			})
		)
	})
}

function press(target: Element, key: string, more: KeyboardEventInit = {}): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })

	act(() => {
		target.dispatchEvent(event)
	})

	return event
}

function part(container: HTMLElement, key: number, selector: string): HTMLElement {
	const found = wrapper(container, key).querySelector<HTMLElement>(selector)

	if (found === null) throw new Error(`no ${selector} in control ${String(key)}`)

	return found
}

function rowControl(key: number, kind: SheetFormControl["kind"], row: number, text = ""): SheetFormControl {
	return { ...control(key, kind, text), anchor: { ...ANCHOR, from: { ...ANCHOR.from, row }, to: { ...ANCHOR.to, row: row + 1 } } }
}

function hiddenRows(first: number, last: number): SheetAxisLayout {
	const count = last - first + 1

	return {
		defaultSize: 20,
		indices: Uint32Array.from({ length: count }, (_, k) => first + k),
		sizes: new Float32Array(count).fill(20),
		styles: new Uint32Array(count),
		flags: new Uint16Array(count).fill(AxisFlag.HIDDEN)
	}
}

describe("a selected form control", () => {
	const drag = (container: HTMLElement, target: Element, dx: number, dy: number): void => {
		pointer(target, "pointerdown", 100, 100)
		pointer(target, "pointermove", 100 + dx, 100 + dy)
		pointer(target, "pointerup", 100 + dx, 100 + dy)
		expect(container.isConnected).toBe(true)
	}
	const moves = (): { list: DrawingAnchor[]; onMove: SheetFormControlsProps["onMove"] } => {
		const list: DrawingAnchor[] = []

		return {
			list,
			onMove: (_control, anchor) => {
				list.push(anchor)

				return Promise.resolve(true)
			}
		}
	}

	it("is resized by a handle and moved by its body", () => {
		const sheet = sheetHarness()
		const { list, onMove } = moves()

		sheet.show([control(0, "button", "Run")], { selected: 0, onMove })
		drag(sheet.container, part(sheet.container, 0, '[data-handle="se"]'), 64, 20)
		expect(list).toEqual([{ ...ANCHOR, to: { row: 5, col: 4, rowOff: 0, colOff: 0 } }])

		sheet.show([control(0, "button", "Run")], { selected: 0, onMove })
		drag(sheet.container, part(sheet.container, 0, '[data-handle="nw"]'), 64, 20)
		expect(list[1]).toEqual({ ...ANCHOR, from: { row: 1, col: 1, rowOff: 0, colOff: 0 } })

		sheet.show([control(0, "button", "Run")], { selected: 0, onMove })
		drag(sheet.container, part(sheet.container, 0, '[role="button"]'), 64, 20)
		expect(list[2]).toEqual({
			...ANCHOR,
			from: { row: 1, col: 1, rowOff: 0, colOff: 0 },
			to: { row: 5, col: 4, rowOff: 0, colOff: 0 }
		})
	})

	it("goes back where it was on Escape while dragged, still selected", () => {
		const sheet = sheetHarness()
		const { list, onMove } = moves()
		const selections: unknown[] = []

		sheet.show([control(0, "button", "Run")], { selected: 0, onMove, onSelect: entry => selections.push(entry) })

		const element = wrapper(sheet.container, 0)
		const before = element.style.cssText

		for (const target of [part(sheet.container, 0, '[role="button"]'), part(sheet.container, 0, '[data-handle="se"]')]) {
			pointer(target, "pointerdown", 100, 100)
			pointer(target, "pointermove", 164, 160)
			expect(element.style.cssText).not.toBe(before)
			expect(press(element, "Escape").defaultPrevented).toBe(true)
			expect(element.style.cssText).toBe(before)
			pointer(target, "pointermove", 180, 180)
			pointer(target, "pointerup", 180, 180)
			expect(element.style.cssText).toBe(before)
		}

		expect(list).toEqual([])
		expect(selections).toEqual([])
		expect(sheet.focus).not.toHaveBeenCalled()

		// At rest, Escape gives the keys back.
		press(element, "Escape")
		expect(selections).toEqual([null])
		expect(sheet.focus).toHaveBeenCalledTimes(1)
	})

	it("goes back on Escape as it is dragged, though a field beside the sheet has the keys, which it keeps", () => {
		const sheet = sheetHarness()
		const { list, onMove } = moves()
		const field = document.body.appendChild(document.createElement("input"))

		sheet.show([control(0, "button", "Run")], { selected: 0, onMove })

		const element = wrapper(sheet.container, 0)
		const button = part(sheet.container, 0, '[role="button"]')
		const before = element.style.cssText

		field.focus()
		pointer(button, "pointerdown", 100, 100)
		pointer(button, "pointermove", 164, 160)
		expect(element.style.cssText).not.toBe(before)
		expect(press(field, "Escape").defaultPrevented).toBe(true)
		expect(element.style.cssText).toBe(before)
		expect(document.activeElement).toBe(field)

		// The drag over, the field's Escape is its own.
		pointer(button, "pointerup", 164, 160)
		expect(list).toEqual([])
		expect(press(field, "Escape").defaultPrevented).toBe(false)
	})

	it("takes the finger that drags it, a list box's rows too", () => {
		const items = Array.from({ length: 40 }, (_, k) => `Item ${String(k)}`)
		const values = new Map([0, 1].map(key => [key, { key, value: 1, items }]))
		const sheet = sheetHarness()
		const list = [control(0, "listBox"), control(1, "dropDown"), control(2, "scrollBar")]

		sheet.show(list, {}, values)
		expect(wrapper(sheet.container, 0).style.touchAction).toBe("")
		expect(part(sheet.container, 0, '[role="listbox"]').style.touchAction).toBe("")
		expect(wrapper(sheet.container, 2).style.touchAction).toBe("")

		// The open list of a drop-down scrolls under the finger.
		act(() => part(sheet.container, 1, '[role="combobox"] > div').click())
		expect(part(sheet.container, 1, '[role="listbox"]').style.touchAction).toBe("")

		sheet.show(list, { selected: 0 }, values)
		expect(wrapper(sheet.container, 0).style.touchAction).toBe("none")
		expect(part(sheet.container, 0, '[role="listbox"]').style.touchAction).toBe("none")

		sheet.show(list, { selected: 2 }, values)
		expect(wrapper(sheet.container, 2).style.touchAction).toBe("none")
	})
})

describe("form controls in hidden rows and columns", () => {
	const keys = (container: HTMLElement): number[] =>
		[...container.querySelectorAll<HTMLElement>("[data-control-key]")].map(element => Number(element.getAttribute("data-control-key")))

	it("are not mounted until the rows show again", () => {
		const list = Array.from({ length: 2_000 }, (_, row) => rowControl(row, "checkBox", row, `Row ${String(row + 1)}`))
		const sheet = sheetHarness()

		sheet.show(list, { selected: 1_500 })
		expect(keys(sheet.container)).toContain(25)

		sheet.state.rows = hiddenRows(20, 1_999)
		sheet.frame()
		expect(keys(sheet.container).sort((a, b) => a - b)).toEqual([...Array.from({ length: 20 }, (_, k) => k), 1_500])

		sheet.state.rows = flatAxis(20)
		sheet.frame()
		expect(keys(sheet.container)).toContain(25)
		expect(wrapper(sheet.container, 25).parentElement?.style.visibility).toBe("visible")
	})

	it("are not mounted in a hidden column, nor copied in a split window", () => {
		const column = sheetHarness({ cols: { ...hiddenRows(0, 2), defaultSize: 64 } })

		column.show([control(0, "checkBox", "On")])
		expect(keys(column.container)).toEqual([])
		act(() => root?.unmount())
		document.body.replaceChildren()

		const split = sheetHarness({
			rows: hiddenRows(3, 6),
			split: { x: 0, y: 120, firstRow: 0, firstCol: 0, topRow: 6, leftCol: 0 } as unknown as SheetLayout["split"]
		})

		split.show([rowControl(0, "checkBox", 4, "On")])
		expect(keys(split.container)).toEqual([])
		expect(split.container.querySelector(".fo-sheet-control-echo")).toBeNull()
	})
})

describe("keys on a form control", () => {
	const Z = { code: "KeyZ", ctrlKey: true }

	it("undo and redo from an operated and a selected one, before its own keys", async () => {
		const sheet = sheetHarness()
		const deleted: unknown[] = []

		sheet.show([control(0, "checkBox", "On")])
		expect(press(part(sheet.container, 0, '[role="checkbox"]'), "z", Z).defaultPrevented).toBe(true)
		expect(sheet.undo).toHaveBeenCalledTimes(1)
		expect(press(part(sheet.container, 0, '[role="checkbox"]'), "y", { code: "KeyY", ctrlKey: true }).defaultPrevented).toBe(true)
		expect(sheet.redo).toHaveBeenCalledTimes(1)

		sheet.show([control(0, "checkBox", "On")], {
			selected: 0,
			bindings: { undo: "alt+backspace" },
			onDelete: entry => deleted.push(entry)
		})
		press(wrapper(sheet.container, 0), "Backspace", { code: "Backspace", altKey: true })
		expect(sheet.undo).toHaveBeenCalledTimes(2)
		expect(deleted).toEqual([])

		// An input method's key, and a workbook that takes no change: the key is left alone.
		expect(
			press(wrapper(sheet.container, 0), "Backspace", { code: "Backspace", altKey: true, isComposing: true }).defaultPrevented
		).toBe(false)
		sheet.show([control(0, "checkBox", "On")])
		sheet.state.canChange = false
		expect(press(part(sheet.container, 0, '[role="checkbox"]'), "z", Z).defaultPrevented).toBe(false)
		expect(sheet.undo).toHaveBeenCalledTimes(2)
		await act(() => Promise.resolve())
	})

	it("undo from a copy in another pane of a split window", () => {
		const sheet = sheetHarness({
			top: 200,
			split: { x: 0, y: 120, firstRow: 0, firstCol: 0, topRow: 6, leftCol: 0 } as unknown as SheetLayout["split"]
		})

		sheet.show([
			{ ...control(0, "checkBox", "On"), anchor: { ...ANCHOR, from: { ...ANCHOR.from, row: 2 }, to: { ...ANCHOR.to, row: 20 } } }
		])

		const copy = sheet.container.querySelector('.fo-sheet-control-echo [role="checkbox"]')

		if (copy === null) throw new Error("no copy")

		press(copy, "z", Z)
		expect(sheet.undo).toHaveBeenCalledTimes(1)
	})

	it("go back to the grid when the undone step removed the control, and stay with one that is still there", async () => {
		const sheet = sheetHarness()
		const nextFrame = (): Promise<void> => act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))

		sheet.show([control(0, "checkBox", "On")], { selected: 0 })
		expect(document.activeElement).toBe(wrapper(sheet.container, 0))
		press(wrapper(sheet.container, 0), "z", Z)
		await nextFrame()
		await nextFrame()
		expect(sheet.focus).not.toHaveBeenCalled()

		sheet.undo.mockImplementationOnce(() => {
			sheet.show([])

			return Promise.resolve({ ok: true })
		})
		press(wrapper(sheet.container, 0), "z", Z)
		await nextFrame()
		await nextFrame()
		expect(sheet.focus).toHaveBeenCalledTimes(1)
	})

	it("go back to the grid when the undone step hides the control's row", async () => {
		const sheet = sheetHarness()
		const due: FrameRequestCallback[] = []
		// What a frame changes is rendered after it.
		const nextFrame = (): void =>
			act(() => {
				for (const callback of due.splice(0)) callback(0)
			})

		sheet.show([control(0, "checkBox", "On")])

		const box = part(sheet.container, 0, '[role="checkbox"]')

		act(() => box.focus())
		vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(callback => due.push(callback))
		sheet.undo.mockImplementationOnce(() => {
			sheet.state.rows = hiddenRows(0, 10)
			requestAnimationFrame(() => sheet.frame())

			return Promise.resolve({ ok: true })
		})
		press(box, "z", Z)
		await act(() => Promise.resolve())
		nextFrame()
		expect(box.isConnected).toBe(false)
		nextFrame()
		expect(sheet.focus).toHaveBeenCalledTimes(1)
	})

	it("Escape closes an open drop-down first, then goes back to the cells", () => {
		const sheet = sheetHarness()

		sheet.show([control(0, "dropDown")], {}, new Map([[0, { key: 0, value: 1, items: ["A", "B", "C"] }]]))

		const box = part(sheet.container, 0, '[role="combobox"]')

		press(box, "Enter")
		expect(box.getAttribute("aria-expanded")).toBe("true")
		press(box, "Escape")
		expect(box.getAttribute("aria-expanded")).toBe("false")
		expect(sheet.focus).not.toHaveBeenCalled()
		expect(press(box, "Escape").defaultPrevented).toBe(true)
		expect(sheet.focus).toHaveBeenCalledTimes(1)
	})

	it("Alt with an arrow opens a drop-down's list, an arrow alone steps its value", () => {
		const sheet = sheetHarness()
		const changes: number[] = []

		sheet.show(
			[control(0, "dropDown")],
			{ onChange: (_control, value) => changes.push(value) },
			new Map([[0, { key: 0, value: 2, items: ["A", "B", "C"] }]])
		)

		const box = part(sheet.container, 0, '[role="combobox"]')

		for (const key of ["ArrowDown", "ArrowUp"]) {
			expect(press(box, key, { altKey: true }).defaultPrevented).toBe(true)
			expect(box.getAttribute("aria-expanded")).toBe("true")
			press(box, "Escape")
		}

		expect(changes).toEqual([])
		press(box, "ArrowDown")
		press(box, "ArrowUp")
		expect(changes).toEqual([3, 1])
	})
})

describe("an open drop-down", () => {
	const values = new Map([0, 1].map(key => [key, { key, value: 1, items: ["A", "B", "C"] }]))

	it("lies over the controls below it while its list is open", () => {
		const sheet = sheetHarness()
		const zIndex = (key: number): string => wrapper(sheet.container, key).parentElement?.style.zIndex ?? ""
		const list = [rowControl(0, "dropDown", 0), rowControl(1, "dropDown", 1)]
		const box = (): HTMLElement => part(sheet.container, 0, '[role="combobox"]')

		sheet.show(list, { selected: 1 }, values)
		expect([zIndex(0), zIndex(1)]).toEqual(["", "1"])
		press(box(), "Enter")
		expect([zIndex(0), zIndex(1)]).toEqual(["2", "1"])
		press(box(), "Escape")
		expect([zIndex(0), zIndex(1)]).toEqual(["", "1"])

		// Gone with its list open: another of its key starts closed, in its place.
		press(box(), "Enter")
		sheet.show([list[1] as SheetFormControl], {}, values)
		sheet.show(list, {}, values)
		expect([zIndex(0), zIndex(1)]).toEqual(["", ""])
	})

	it("keeps the focus when an item is chosen with the pointer", () => {
		const sheet = sheetHarness()
		const changes: number[] = []

		sheet.show(
			[control(0, "dropDown")],
			{ onChange: (_control, value) => changes.push(value) },
			new Map([[0, { key: 0, value: 2, items: ["A", "B", "C"] }]])
		)
		press(part(sheet.container, 0, '[role="combobox"]'), "Enter")
		act(() => {
			part(sheet.container, 0, '[role="listbox"]').focus()
		})
		act(() => {
			part(sheet.container, 0, '[role="option"]').click()
		})
		expect(changes).toEqual([1])
		expect(document.activeElement).toBe(part(sheet.container, 0, '[role="combobox"]'))
	})
})

describe("the wheel over a form control", () => {
	const wheel = (target: Element, init: WheelEventInit): void => {
		act(() => {
			target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }))
		})
	}

	it("scrolls a list that overflows, and the sheet over anything else", () => {
		const items = Array.from({ length: 40 }, (_, k) => `Item ${String(k)}`)
		const sheet = sheetHarness()

		sheet.show([control(0, "listBox"), control(1, "checkBox", "On")], {}, new Map([[0, { key: 0, value: 1, items }]]))

		const list = part(sheet.container, 0, '[role="listbox"]')
		const row = part(sheet.container, 0, '[role="option"]')

		Object.defineProperty(list, "clientHeight", { value: 80, configurable: true })
		Object.defineProperty(list, "scrollHeight", { value: 576, configurable: true })
		wheel(row, { deltaY: 40 })
		wheel(row, { deltaY: -40 })
		expect(sheet.scrollBy).not.toHaveBeenCalled()
		wheel(row, { deltaX: 40 })
		wheel(part(sheet.container, 1, '[role="checkbox"]'), { deltaY: 30 })
		expect(sheet.scrollBy.mock.calls).toEqual([
			[40, 0],
			[0, 30]
		])

		// All its items show (their height rounded up by a pixel).
		Object.defineProperty(list, "scrollHeight", { value: 81, configurable: true })
		wheel(row, { deltaY: 40 })
		expect(sheet.scrollBy).toHaveBeenLastCalledWith(0, 40)
	})
})

describe("a finger on a form control that is not selected", () => {
	const touch = { pointerType: "touch" }

	it("pans the sheet past a tap's slop, and a tap still operates it", () => {
		for (const rightToLeft of [false, true]) {
			const sheet = sheetHarness({ rightToLeft })
			const changes: number[] = []

			sheet.show([control(0, "checkBox", "On")], { onChange: (_control, value) => changes.push(value) })

			const box = part(sheet.container, 0, '[role="checkbox"]')

			expect(wrapper(sheet.container, 0).style.touchAction).toBe("none")
			pointer(box, "pointerdown", 100, 300, touch)
			pointer(box, "pointermove", 101, 296, touch)
			expect(sheet.scrollBy).not.toHaveBeenCalled()
			pointer(box, "pointermove", 95, 260, touch)
			pointer(box, "pointermove", 90, 250, touch)
			// A second finger is no part of it.
			pointer(box, "pointermove", 10, 10, { ...touch, pointerId: 2, isPrimary: false })
			pointer(box, "pointerup", 90, 250, touch)
			act(() => box.click())
			expect(sheet.scrollBy.mock.calls).toEqual(
				rightToLeft
					? [
							[-5, 40],
							[-5, 10]
						]
					: [
							[5, 40],
							[5, 10]
						]
			)
			expect(changes).toEqual([])

			pointer(box, "pointerdown", 100, 300, touch)
			pointer(box, "pointerup", 101, 301, touch)
			act(() => box.click())
			expect(changes).toEqual([1])
			expect(sheet.scrollBy).toHaveBeenCalledTimes(2)
			act(() => root?.unmount())
			document.body.replaceChildren()
		}
	})

	it("leaves the sheet to a pinch once another finger is on the cells", () => {
		const sheet = sheetHarness()
		const changes: number[] = []

		sheet.show([control(0, "checkBox", "On")], { onChange: (_control, value) => changes.push(value) })

		const box = part(sheet.container, 0, '[role="checkbox"]')

		for (const pansFirst of [true, false]) {
			sheet.scrollBy.mockClear()
			sheet.state.fingers = 0
			pointer(box, "pointerdown", 100, 300, touch)

			if (pansFirst) pointer(box, "pointermove", 100, 260, touch)

			expect(sheet.scrollBy).toHaveBeenCalledTimes(pansFirst ? 1 : 0)
			sheet.state.fingers = 2
			pointer(box, "pointermove", 100, 220, touch)
			// The other finger lifts first: this one does not start to pan again.
			sheet.state.fingers = 1
			pointer(box, "pointermove", 100, 180, touch)
			pointer(box, "pointerup", 100, 180, touch)
			act(() => box.click())
			expect(sheet.scrollBy).toHaveBeenCalledTimes(pansFirst ? 1 : 0)
			expect(changes).toEqual([])
		}
	})

	it("leaves a scroll bar, a list and the mouse alone", () => {
		const sheet = sheetHarness()

		sheet.show(
			[control(0, "scrollBar"), control(1, "listBox"), control(2, "dropDown"), control(3, "checkBox")],
			{},
			new Map([1, 2].map(key => [key, { key, value: 1, items: ["A", "B", "C"] }]))
		)
		act(() => part(sheet.container, 2, '[role="combobox"] > div').click())

		for (const target of [
			part(sheet.container, 0, '[role="scrollbar"]'),
			part(sheet.container, 1, '[role="option"]'),
			part(sheet.container, 2, '[role="option"]')
		]) {
			pointer(target, "pointerdown", 100, 300, touch)
			pointer(target, "pointermove", 100, 200, touch)
			pointer(target, "pointerup", 100, 200, touch)
		}

		const box = part(sheet.container, 3, '[role="checkbox"]')

		pointer(box, "pointerdown", 100, 300)
		pointer(box, "pointermove", 100, 200)
		pointer(box, "pointerup", 100, 200)
		expect(sheet.scrollBy).not.toHaveBeenCalled()
	})
})

describe("text over the cells", () => {
	const THEME = "var(--fo-sheet-text, #000000)"

	it("is drawn as the cells draw automatic text: the theme's colour, black over a fill", () => {
		const sheet = sheetHarness()
		const list = [
			rowControl(0, "checkBox", 0, "Agree"),
			rowControl(1, "label", 1, "Name"),
			rowControl(2, "button", 2, "Run"),
			rowControl(3, "listBox", 3)
		]
		const color = (key: number, selector: string): string => {
			const elements = wrapper(sheet.container, key).querySelectorAll<HTMLElement>(selector)

			return elements[elements.length - 1]?.style.color ?? "none"
		}

		sheet.show(list, {}, new Map([[3, { key: 3, value: 0, items: ["A"] }]]))
		expect(color(0, '[role="checkbox"] > span')).toBe(THEME)
		expect(color(1, "span")).toBe(THEME)
		// On the controls' own light faces: the wrapper's black.
		expect(wrapper(sheet.container, 2).style.color).toBe("#000000")
		expect(color(2, '[role="button"]')).toBe("")
		expect(color(3, '[role="option"]')).toBe("#000000")

		// A cell filled under a caption, then a merged block under both.
		sheet.state.looks.push({ row: 0, col: 0, style: { fill: 0xffffff } })
		sheet.state.version++
		sheet.frame()
		expect(color(0, '[role="checkbox"] > span')).toBe("#000000")
		expect(color(1, "span")).toBe(THEME)

		sheet.state.merges = [{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 }]
		sheet.state.version++
		sheet.frame()
		expect(color(1, "span")).toBe("#000000")

		sheet.state.looks.length = 0
		sheet.state.version++
		sheet.frame()
		expect(color(0, '[role="checkbox"] > span')).toBe(THEME)
		expect(color(1, "span")).toBe(THEME)
	})

	it("keeps black over a drawing under it, one not hidden", () => {
		const sheet = sheetHarness()
		const color = (key: number, selector: string): string | undefined => part(sheet.container, key, selector).style.color
		const over = { anchor: { ...ANCHOR, to: { ...ANCHOR.to, row: 2 } }, hidden: false }

		// A shape over the first two rows, its cells without a fill.
		sheet.state.drawings = [over]
		sheet.show([rowControl(0, "checkBox", 0, "Agree"), rowControl(1, "label", 1, "Name"), rowControl(2, "label", 2, "Below")])
		expect(color(0, '[role="checkbox"] > span:last-child')).toBe("#000000")
		expect(color(1, "span")).toBe("#000000")
		expect(color(2, "span")).toBe(THEME)

		sheet.state.drawings = [{ ...over, hidden: true }]
		sheet.state.version++
		sheet.frame()
		expect(color(0, '[role="checkbox"] > span:last-child')).toBe(THEME)
		expect(color(1, "span")).toBe(THEME)
	})

	it("reads only the cells of the controls that come into view while the sheet scrolls", () => {
		const sheet = sheetHarness()
		const list = Array.from({ length: 200 }, (_, row) => rowControl(row, "checkBox", row, "Agree"))
		const mounted = (): Set<string | null> =>
			new Set([...sheet.container.querySelectorAll("[data-control-key]")].map(element => element.getAttribute("data-control-key")))

		sheet.state.looks.push({ row: 0, col: 0, style: { fill: 0xffffff } })
		sheet.show(list)

		const before = mounted()

		sheet.peek.mockClear()
		sheet.state.top = 60
		sheet.frame()

		const added = [...mounted()].filter(key => !before.has(key)).length

		expect(added).toBeGreaterThan(0)
		expect(sheet.peek).toHaveBeenCalledTimes(added)
		// One that stayed keeps its answer.
		expect(part(sheet.container, 0, '[role="checkbox"] > span:last-child').style.color).toBe("#000000")
	})

	it("reads the cells only when they changed", () => {
		const sheet = sheetHarness()

		sheet.show([rowControl(0, "checkBox", 0, "Agree")])

		sheet.peek.mockClear()
		sheet.frame()
		sheet.frame()
		expect(sheet.peek).not.toHaveBeenCalled()
		sheet.state.version++
		sheet.frame()
		expect(sheet.peek).toHaveBeenCalledTimes(1)
	})
})

describe("keyboard focus on a form control", () => {
	it("is shown by the stylesheet's ring on the control, which no inline outline hides", () => {
		const sheet = sheetHarness()
		const kinds = ["checkBox", "optionButton", "dropDown", "listBox", "spinner", "scrollBar"] as const

		sheet.show(kinds.map((kind, key) => control(key, kind)))

		kinds.forEach((_, key) => {
			const field = wrapper(sheet.container, key).firstElementChild as HTMLElement

			expect(field.tabIndex).toBe(0)
			expect(field.style.outline).toBe("")
		})

		const css = readFileSync(join(import.meta.dirname, "../css/sheet.css"), "utf8")

		expect(css).toMatch(/\.fo-sheet-control:has\(> :focus-visible\)::after[^{]*\{[^}]*--fo-focus-ring/)
	})
})

describe("a scroll bar's thumb", () => {
	const setup = (value: number): { thumb: HTMLElement; track: HTMLElement; changes: number[] } => {
		const sheet = sheetHarness()
		const changes: number[] = []

		sheet.show(
			[{ ...control(0, "scrollBar"), horizontal: true }],
			{ onChange: (_control, next) => changes.push(next) },
			new Map([[0, { key: 0, value, items: [] }]])
		)

		const track = part(sheet.container, 0, '[role="scrollbar"]').children[1] as HTMLElement

		// 100 px for the thumb (16 px) to go over 0 to 100.
		track.getBoundingClientRect = () => new DOMRect(0, 0, 116, 16)

		return { track, thumb: track.firstElementChild as HTMLElement, changes }
	}

	it("changes nothing when pressed and let go in place", () => {
		const { thumb, changes } = setup(50)

		pointer(thumb, "pointerdown", 52, 8)
		expect(thumb.style.left).toContain("50%")
		pointer(thumb, "pointermove", 52, 12)
		pointer(thumb, "pointerup", 52, 12)
		expect(changes).toEqual([])
	})

	it("leaves a value outside its range alone until it is dragged", () => {
		const { thumb, changes } = setup(200)

		pointer(thumb, "pointerdown", 102, 8)
		pointer(thumb, "pointerup", 102, 8)
		expect(changes).toEqual([])
	})

	it("follows the pointer from where it was grabbed, and the track still pages", () => {
		const { track, thumb, changes } = setup(50)

		pointer(thumb, "pointerdown", 52, 8)
		pointer(thumb, "pointermove", 62, 8)
		expect(thumb.style.left).toContain("60%")
		pointer(thumb, "pointerup", 62, 8)
		expect(changes).toEqual([60])

		pointer(track, "pointerdown", 100, 8)
		pointer(track, "pointerdown", 10, 8)
		expect(changes).toEqual([60, 60, 40])
	})
})
