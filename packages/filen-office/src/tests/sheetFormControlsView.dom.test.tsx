// @vitest-environment happy-dom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import type { SheetFormControl, SheetFormControlValue } from "../core/xlsx/controls/feature"
import { SheetFormControls, type SheetFormControlsProps } from "../react/sheet/drawings/SheetFormControls"
import type { SheetAxisLayout, SheetLayout } from "../core/sheet/protocol"
import { createGridAxis } from "../react/sheet/axis"
import type { SheetGridModel } from "../react/sheet/model"
import type { SheetGridHandle } from "../react/sheet/SheetGrid"
import { gridView } from "../react/sheet/view"

// Form controls drawn over the grid: a group box or label passes presses through except on its frame and text, and
// lies under the controls it frames; a list draws only the rows in view; one across a split window's divide shows in
// both panes.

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

// A grid of 64 × 20 px cells, 800 × 600 px in view, scrolled to `top`.
function placedGrid(top = 0): { grid: Pick<SheetGridModel, "axes" | "layout">; handle: { current: SheetGridHandle } } {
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
		grid: { axes: () => flat as unknown as ReturnType<SheetGridModel["axes"]>, layout: () => layout },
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
		const grid: Pick<SheetGridModel, "axes" | "layout"> = {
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
