// @vitest-environment happy-dom
import { act, type PointerEvent as ReactPointerEvent } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EMU_PER_PX } from "../core/drawingml/reader"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type SlideGuide, type Xfrm } from "../core/presentation/model"
import type { SlideLayer, SlideRender } from "../core/presentation/output"
import type { CommandResult } from "../dom/presentation/protocol"
import type { ObjectKeyBindings } from "../react/presentation/edit/keyboard"
import { HIT_MARGIN_PX, ShapeEditLayer } from "../react/presentation/edit/overlay"
import { createShapeSelection, type ShapeSelection } from "../react/presentation/edit/selection"
import { SlideViewAids, guideCursor, pressGuide } from "../react/presentation/edit/viewAids"

// The drawing guides under a shape layer: the layer offers them a press that hits no shape, and they take it only
// within their reach, starting the guide's drag; the cursor shows where one would.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const SIZE = { cx: 9_144_000, cy: 6_858_000 }
const GUIDES: readonly SlideGuide[] = [{ axis: "x", at: 100 * EMU_PER_PX }]
const LABELS = { vertical: "Vertical", horizontal: "Horizontal", position: () => "" }

let container: HTMLDivElement
let root: Root

beforeEach(() => {
	container = document.createElement("div")
	document.body.appendChild(container)
	root = createRoot(container)
})

afterEach(() => {
	act(() => {
		root.unmount()
	})
	container.remove()
})

function press(clientX: number, clientY: number): ReactPointerEvent<HTMLElement> {
	return {
		clientX,
		clientY,
		button: 0,
		pointerId: 1,
		pointerType: "mouse",
		preventDefault: () => undefined,
		stopPropagation: () => undefined
	} as unknown as ReactPointerEvent<HTMLElement>
}

function pointer(type: string, clientX: number): PointerEvent {
	return new PointerEvent(type, { bubbles: true, clientX, clientY: 50, pointerId: 1, button: 0 })
}

describe("drawing guides under a shape layer", () => {
	it("take a press within their reach only, and drag from it", () => {
		const onGuidesChange = vi.fn<(guides: readonly SlideGuide[]) => void>()

		act(() => {
			root.render(
				<SlideViewAids
					size={SIZE}
					scale={1}
					guides={GUIDES}
					onGuidesChange={onGuidesChange}
					labels={LABELS}
				/>
			)
		})

		expect(guideCursor(container, press(102, 50))).toBe("col-resize")
		expect(guideCursor(container, press(120, 50))).toBe("")
		expect(pressGuide(container, press(120, 50))).toBe(false)
		expect(pressGuide(container, press(101, 50))).toBe(true)

		const strip = container.querySelector("[data-fo-guide]")

		if (strip === null) throw new Error("no guide drawn")

		act(() => {
			strip.dispatchEvent(pointer("pointermove", 201))
			strip.dispatchEvent(pointer("pointerup", 201))
		})

		expect(onGuidesChange).toHaveBeenCalledWith([{ axis: "x", at: 200 * EMU_PER_PX }])
	})

	it("offer no press while they cannot move", () => {
		act(() => {
			root.render(
				<SlideViewAids
					size={SIZE}
					scale={1}
					guides={GUIDES}
					labels={LABELS}
				/>
			)
		})

		expect(pressGuide(container, press(100, 50))).toBe(false)
		expect(guideCursor(container, press(100, 50))).toBe("")
	})
})

// Both layers as the editor composes them: siblings in one overlay element, the guides first (under), the shape layer
// over them, at scale 1 (1 screen px = 1 slide px).
describe("drawing guides under the shape layer", () => {
	const ref = slideRef(256)
	const box = (x: number, y: number, cx: number, cy: number): Xfrm => ({
		x: x * EMU_PER_PX,
		y: y * EMU_PER_PX,
		cx: cx * EMU_PER_PX,
		cy: cy * EMU_PER_PX,
		rot: 0,
		flipH: false,
		flipV: false
	})
	const BINDINGS: ObjectKeyBindings = {
		selectAll: "mod+a",
		duplicate: "mod+d",
		group: "mod+g",
		ungroup: "mod+shift+u",
		bringToFront: "mod+shift+]",
		sendToBack: "mod+shift+[",
		bringForward: "mod+]",
		sendBackward: "mod+["
	}
	// One shape, x 150..350 and y 100..200; its left edge lies on the vertical guide at x 150.
	const SHAPE = box(150, 100, 200, 100)
	const AT_EDGE: readonly SlideGuide[] = [{ axis: "x", at: 150 * EMU_PER_PX }]

	let selection: ShapeSelection
	let ops: DeckOp[]
	let onGuidesChange: ReturnType<typeof vi.fn<(guides: readonly SlideGuide[]) => void>>

	function renderOf(): SlideRender {
		const layer = {
			shape: { slide: ref, id: 2 },
			role: "shape",
			drawing: { width: 200, height: 100 },
			matrix: [1, 0, 0, 1, 150, 100],
			box: { id: 2, xfrm: SHAPE }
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

	function mount(): void {
		const render = renderOf()
		const content = document.createElement("div")
		const painted = document.createElement("div")

		painted.dataset["foLayer"] = "0"
		content.className = "fo-slide-content"
		content.append(painted)
		container.className = "fo-slide-frame"
		container.before(content)
		act(() => {
			root.render(
				<>
					<SlideViewAids
						size={SIZE}
						scale={1}
						guides={AT_EDGE}
						onGuidesChange={onGuidesChange}
						labels={LABELS}
					/>
					<ShapeEditLayer
						render={render}
						size={SIZE}
						guides={AT_EDGE}
						scale={1}
						selection={selection}
						editable
						bindings={BINDINGS}
						labels={{ canvas: "Slide editor", keys: "", describe: () => "" }}
						command={op => {
							ops.push(op)

							return Promise.resolve({ ok: true, revision: 1, dirty: true } as CommandResult)
						}}
					/>
				</>
			)
		})
		// The shape layer reaches past the slide by HIT_MARGIN_PX on every side; the guides lie on the slide.
		vi.spyOn(layer(), "getBoundingClientRect").mockReturnValue({
			left: -HIT_MARGIN_PX,
			top: -HIT_MARGIN_PX,
			width: SIZE.cx / EMU_PER_PX + 2 * HIT_MARGIN_PX,
			height: SIZE.cy / EMU_PER_PX + 2 * HIT_MARGIN_PX
		} as DOMRect)
		vi.spyOn(aids(), "getBoundingClientRect").mockReturnValue({ left: 0, top: 0 } as DOMRect)
	}

	const layer = (): HTMLElement => container.querySelector<HTMLElement>("[data-fo-shape-edit]") as HTMLElement
	const aids = (): HTMLElement => container.querySelector<HTMLElement>("[data-fo-view-aids]") as HTMLElement
	const strip = (): HTMLElement => container.querySelector<HTMLElement>("[data-fo-guide]") as HTMLElement

	function on(target: HTMLElement, type: string, x: number, y: number): void {
		act(() => {
			target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y }))
		})
	}

	async function settle(): Promise<void> {
		await act(async () => {
			await Promise.resolve()
		})
	}

	beforeEach(() => {
		selection = createShapeSelection()
		ops = []
		onGuidesChange = vi.fn<(guides: readonly SlideGuide[]) => void>()
	})

	afterEach(() => {
		container.previousElementSibling?.remove()
		vi.restoreAllMocks()
	})

	it("sit in the element the shape layer sits in", () => {
		mount()
		expect(layer().parentElement).toBe(container)
		expect(aids().parentElement).toBe(layer().parentElement)
	})

	it("leave a press on a shape over a guide to the shape", async () => {
		mount()
		on(layer(), "pointerdown", 152, 150)
		on(layer(), "pointermove", 202, 150)
		on(layer(), "pointerup", 252, 150)
		await settle()
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 250 * EMU_PER_PX } }])
		expect(strip().hasPointerCapture(1)).toBe(false)
		expect(onGuidesChange).not.toHaveBeenCalled()
	})

	it("leave a press on a selected shape's handle over a guide to the handle", async () => {
		mount()
		on(layer(), "pointerdown", 200, 150)
		on(layer(), "pointerup", 200, 150)
		expect(selection.getSnapshot().ids).toEqual([2])
		// The left edge's middle handle, on the guide.
		on(layer(), "pointerdown", 150, 150)
		on(layer(), "pointermove", 140, 150)
		on(layer(), "pointerup", 130, 150)
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 130 * EMU_PER_PX, cx: 220 * EMU_PER_PX } }])
		expect(onGuidesChange).not.toHaveBeenCalled()
	})

	it("take a press on the guide where no shape is, the guide's strip capturing the pointer from the layer", () => {
		mount()
		on(layer(), "pointerdown", 200, 150)
		on(layer(), "pointerup", 200, 150)

		const layerCapture = vi.spyOn(layer(), "setPointerCapture")
		const layerRelease = vi.spyOn(layer(), "releasePointerCapture")
		const stripCapture = vi.spyOn(strip(), "setPointerCapture")

		on(layer(), "pointerdown", 151, 400)

		const [layerAt] = layerCapture.mock.invocationCallOrder
		const [stripAt] = stripCapture.mock.invocationCallOrder

		expect(layerAt).toBeDefined()
		expect(stripAt).toBeDefined()
		expect(layerAt ?? 0).toBeLessThan(stripAt ?? 0)
		// The layer lets the press go after the guide took it: the strip alone holds the pointer.
		expect(layerRelease).toHaveBeenCalled()
		expect(layerRelease.mock.invocationCallOrder.every(at => at > (stripAt ?? 0))).toBe(true)
		expect(layer().hasPointerCapture(1)).toBe(false)
		expect(strip().hasPointerCapture(1)).toBe(true)
		// No marquee started: the selection stays.
		expect(selection.getSnapshot().ids).toEqual([2])

		on(strip(), "pointermove", 251, 400)
		on(strip(), "pointerup", 251, 400)
		// The layer's own release of that pointer is not a press of its.
		on(layer(), "pointerup", 251, 400)
		expect(onGuidesChange).toHaveBeenCalledTimes(1)
		expect(onGuidesChange).toHaveBeenCalledWith([{ axis: "x", at: 250 * EMU_PER_PX }])
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(ops).toEqual([])
	})

	it("leave a press away from every guide and shape to the marquee", () => {
		mount()
		on(layer(), "pointerdown", 600, 400)
		expect(strip().hasPointerCapture(1)).toBe(false)
		expect(layer().hasPointerCapture(1)).toBe(true)
		on(layer(), "pointermove", 100, 50)
		on(layer(), "pointerup", 100, 50)
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(onGuidesChange).not.toHaveBeenCalled()
	})

	it("show the guide's cursor over it where no shape is, and the shape's over a shape", () => {
		mount()
		on(layer(), "pointermove", 151, 400)
		expect(layer().style.cursor).toBe("col-resize")
		on(layer(), "pointermove", 152, 150)
		expect(layer().style.cursor).toBe("move")
		on(layer(), "pointermove", 600, 400)
		expect(layer().style.cursor).toBe("")
	})
})
