// @vitest-environment happy-dom
import { isMacPlatform } from "@filen/shared/keymap"
import { act } from "react"
import { createPortal } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type PresetGeometry, type ShapeLocks, type SlideRef, type Xfrm } from "../core/presentation/model"
import type { SlideLayer, SlideRender, TextSeed } from "../core/presentation/output"
import type { CommandResult } from "../dom/presentation/protocol"
import { HANDLES_LIMIT } from "../react/presentation/edit/handles"
import type { ObjectKeyBindings } from "../react/presentation/edit/keyboard"
import { HIT_MARGIN_PX, ShapeEditLayer, type ShapeEditLayerProps } from "../react/presentation/edit/overlay"
import { createShapeSelection, type ShapeSelection } from "../react/presentation/edit/selection"
import type { TextEditing } from "../react/presentation/edit/text/editing"
import { createFormatPainter, type FormatPainterHost } from "../react/presentation/edit/text/painter"
import { SlideViewAids } from "../react/presentation/edit/viewAids"

// The canvas layer's pointer and keys against renders of plain boxes, at scale 1 (1 screen px = 1 slide px).

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const EMU = 9525
const ref = slideRef(256)
const box = (x: number, y: number, cx: number, cy: number): Xfrm => ({
	x: x * EMU,
	y: y * EMU,
	cx: cx * EMU,
	cy: cy * EMU,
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
// Mod as the app keymap's own Mac test reads it, per test (a test may spy the user agent).
const mod = (): KeyboardEventInit => (isMacPlatform() ? { metaKey: true } : { ctrlKey: true })
const MAC_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"
const LINUX_AGENT = "Mozilla/5.0 (X11; Linux x86_64)"

interface Shape {
	readonly xfrm: Xfrm
	readonly role?: SlideLayer["role"]
	readonly locks?: ShapeLocks
	readonly line?: true
	readonly path?: readonly number[]
	readonly adjust?: PresetGeometry
}

function renderOf(shapes: readonly Shape[], slide: SlideRef = ref): SlideRender {
	const layers = shapes.map(
		(shape, index) =>
			({
				shape: { slide, id: index + 2 },
				role: shape.role ?? "shape",
				drawing: { width: shape.xfrm.cx / EMU, height: shape.xfrm.cy / EMU },
				matrix: [1, 0, 0, 1, shape.xfrm.x / EMU, shape.xfrm.y / EMU],
				box: {
					id: index + 2,
					xfrm: shape.xfrm,
					...(shape.locks === undefined ? {} : { locks: shape.locks }),
					...(shape.line === undefined ? {} : { line: shape.line }),
					...(shape.path === undefined ? {} : { path: shape.path }),
					...(shape.adjust === undefined ? {} : { adjust: shape.adjust })
				}
			}) as unknown as SlideLayer
	)

	return {
		ref: slide,
		index: 0,
		revision: 1,
		hidden: false,
		background: {},
		layers,
		notesText: "",
		animated: false
	} as unknown as SlideRender
}

let host: HTMLDivElement
let root: Root
let selection: ShapeSelection
let ops: DeckOp[]

function mount(shapes: readonly Shape[], extra: Partial<ShapeEditLayerProps> = {}): void {
	const content = document.createElement("div")
	const overlay = document.createElement("div")

	content.className = "fo-slide-content"
	host.replaceChildren(content, overlay)
	root = createRoot(overlay)
	show(renderOf(shapes), extra)
	// The layer reaches past the slide by HIT_MARGIN_PX on every side, as it lies out in a page.
	vi.spyOn(layer(), "getBoundingClientRect").mockReturnValue({
		left: -HIT_MARGIN_PX,
		top: -HIT_MARGIN_PX,
		width: 960 + 2 * HIT_MARGIN_PX,
		height: 540 + 2 * HIT_MARGIN_PX
	} as DOMRect)
}

// The slide painted anew, and the layer over it.
function show(render: SlideRender, extra: Partial<ShapeEditLayerProps> = {}): void {
	host.querySelector(".fo-slide-content")?.replaceChildren(
		...render.layers.map((_layer, index) => {
			const element = document.createElement("div")

			element.dataset["foLayer"] = String(index)

			return element
		})
	)
	update(render, extra)
}

// The layer over a render whose painted layers stay (the slide updated in place).
function update(render: SlideRender, extra: Partial<ShapeEditLayerProps> = {}): void {
	act(() => {
		root.render(
			<ShapeEditLayer
				render={render}
				size={{ cx: 960 * EMU, cy: 540 * EMU }}
				scale={1}
				selection={selection}
				editable
				bindings={BINDINGS}
				labels={{ canvas: "Slide editor", keys: "Press F6 to go to the ribbon.", describe: () => "" }}
				command={op => {
					ops.push(op)

					return Promise.resolve({ ok: true, revision: 1, dirty: true } as CommandResult)
				}}
				{...extra}
			/>
		)
	})
}

const layer = (): HTMLElement => host.querySelector<HTMLElement>("[data-fo-shape-edit]") as HTMLElement

function pointer(type: string, x: number, y: number, init: Partial<PointerEventInit> = {}): void {
	act(() => {
		layer().dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y, ...init }))
	})
}

function click(x: number, y: number, init: Partial<PointerEventInit> = {}): void {
	pointer("pointerdown", x, y, init)
	pointer("pointerup", x, y, init)
}

async function settle(): Promise<void> {
	await act(async () => {
		await Promise.resolve()
	})
}

const paths = (): string[] => [...layer().querySelectorAll("path:not([data-fo-halo])")].map(path => path.getAttribute("d") ?? "")

beforeEach(() => {
	host = document.createElement("div")
	host.className = "fo-slide-frame"
	document.body.append(host)
	selection = createShapeSelection()
	ops = []
})

afterEach(() => {
	act(() => {
		root.unmount()
	})
	host.remove()
	vi.restoreAllMocks()
})

describe("the canvas layer's pointer", () => {
	it("Shift held from the press moves the selected shape along one axis and keeps it selected", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)
		pointer("pointerdown", 150, 150, { shiftKey: true })
		pointer("pointermove", 200, 155, { shiftKey: true })
		pointer("pointerup", 250, 160, { shiftKey: true })
		await settle()
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 200 * EMU, y: 100 * EMU } }])
	})

	it("Shift on a corner handle resizes with the proportions kept", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)
		pointer("pointerdown", 300, 200, { shiftKey: true })
		pointer("pointermove", 350, 210, { shiftKey: true })
		pointer("pointerup", 400, 210, { shiftKey: true })
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { cx: 300 * EMU, cy: 150 * EMU } }])
	})

	it("Shift+click on a selected shape, released without a drag, takes it out of the selection", () => {
		mount([{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(400, 100, 100, 100) }])
		click(150, 150)
		click(450, 150, { shiftKey: true })
		expect(selection.getSnapshot().ids).toEqual([2, 3])
		click(150, 150, { shiftKey: true })
		expect(selection.getSnapshot().ids).toEqual([3])
	})

	it("a second pointer does not drive the first one's drag", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)
		pointer("pointerdown", 150, 150, { pointerType: "touch" })
		pointer("pointermove", 160, 150, { pointerType: "touch" })
		pointer("pointerdown", 800, 500, { pointerId: 2, pointerType: "touch" })
		pointer("pointermove", 820, 500, { pointerId: 2, pointerType: "touch" })
		pointer("pointerup", 820, 500, { pointerId: 2, pointerType: "touch" })
		pointer("pointerup", 170, 150, { pointerType: "touch" })
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 120 * EMU } }])
	})

	it("the rotate handle of a shape at the slide's top edge, drawn above the slide, still turns it", async () => {
		mount([{ xfrm: box(100, 2, 200, 100) }])
		click(150, 50)
		// The knob sits 24 px above the top edge: at y = -22, outside the slide.
		pointer("pointerdown", 200, -22)
		pointer("pointermove", 400, 52)
		pointer("pointerup", 400, 52)
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { rot: 90 * 60000 } }])
	})

	it("a right click selects the shape under it, keeps a selection it lands in, and clears it on empty slide", () => {
		const menu = (x: number, y: number): void => {
			act(() => {
				layer().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y }))
			})
		}

		mount([{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(400, 100, 100, 100) }])
		menu(450, 150)
		expect(selection.getSnapshot().ids).toEqual([3])
		click(150, 150, { shiftKey: true })
		menu(150, 150)
		expect(selection.getSnapshot().ids).toEqual([3, 2])
		// A corner handle of the selection, just outside its box, keeps it.
		menu(305, 205)
		expect(selection.getSnapshot().ids).toEqual([3, 2])
		menu(700, 400)
		expect(selection.getSnapshot().ids).toEqual([])
	})

	it("a secondary press neither selects nor starts a drag; the context menu event does the selecting", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		pointer("pointerdown", 150, 150, { button: 2, pointerType: "mouse" })
		pointer("pointermove", 250, 150, { button: 2, pointerType: "mouse" })
		pointer("pointerup", 250, 150, { button: 2, pointerType: "mouse" })
		await settle()
		expect(selection.getSnapshot().ids).toEqual([])
		expect(ops).toEqual([])
	})

	it("Control+click on a Mac is the secondary click, not an additive press", () => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(MAC_AGENT)
		mount([{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(400, 100, 100, 100) }])
		click(150, 150)
		click(450, 150, { ctrlKey: true, pointerType: "mouse" })
		expect(selection.getSnapshot().ids).toEqual([2])
	})

	it("a move drag snaps the shape's edge to a nearby shape's", async () => {
		mount([{ xfrm: box(100, 100, 100, 100) }, { xfrm: box(300, 300, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 150, 150)
		pointer("pointermove", 247, 150)
		pointer("pointerup", 247, 150)
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 200 * EMU, y: 100 * EMU } }])
	})

	it("a press past the slide that misses every handle clears the selection, as empty canvas does", () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)
		click(500, -30)
		expect(selection.getSnapshot().ids).toEqual([])
	})
})

describe("the file's locks and lines on the canvas", () => {
	it("a shape locked against turning and resizing shows neither handle, and a drag on a corner moves nothing", async () => {
		mount([{ xfrm: box(100, 100, 200, 100), locks: { noRot: true, noResize: true, noMove: true } }])
		click(150, 150)

		const [, outline, rotate, handles] = paths()

		expect(outline).not.toBe("")
		expect(rotate).toBe("")
		expect(handles).toBe("")
		pointer("pointerdown", 300, 200)
		pointer("pointermove", 350, 250)
		pointer("pointerup", 350, 250)
		await settle()
		expect(ops).toEqual([])
	})

	it("a shape locked against selection is never selected by a click, the marquee or Select All", () => {
		mount([{ xfrm: box(100, 100, 200, 100), locks: { noSelect: true } }, { xfrm: box(400, 100, 100, 100) }])
		click(150, 150)
		expect(selection.getSnapshot().ids).toEqual([])
		pointer("pointerdown", 50, 50)
		pointer("pointermove", 600, 300)
		pointer("pointerup", 600, 300)
		expect(selection.getSnapshot().ids).toEqual([3])
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a", code: "KeyA", ...mod() }))
		})
		expect(selection.getSnapshot().ids).toEqual([3])
	})

	it("a line shows a handle on each end and no rotate handle, and dragging an end moves only that end", async () => {
		mount([{ xfrm: box(100, 300, 400, 0), line: true }])
		click(300, 300)

		const [, outline, rotate] = paths()

		expect(outline).toBe("M100.0 300.0L500.0 300.0")
		expect(rotate).toBe("")
		pointer("pointerdown", 500, 300)
		pointer("pointermove", 500, 250)
		pointer("pointerup", 500, 200)
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 100 * EMU, y: 200 * EMU, cx: 400 * EMU, cy: 100 * EMU, flipV: true } }])
	})
})

const painted = (index = 0): string => host.querySelector<HTMLElement>(`[data-fo-layer="${String(index)}"]`)?.style.transform ?? ""

// Where a preview shows a point of what a layer painted (layer px).
function shownAt(x: number, y: number): readonly [number, number] {
	const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = painted().slice("matrix(".length, -1).split(",").map(Number)

	return [Math.round((a * x + c * y + e) * 10) / 10, Math.round((b * x + d * y + f) * 10) / 10]
}

describe("the painted line while one of its ends is dragged", () => {
	const drag = async (line: Shape, from: readonly [number, number], to: readonly [number, number]): Promise<void> => {
		mount([line])
		act(() => {
			selection.set([2])
		})
		pointer("pointerdown", ...from)
		pointer("pointermove", ...to)
		await vi.waitFor(() => {
			expect(painted()).not.toBe("")
		})
	}

	it("a flat line turns onto its new segment, its stroke as wide as before", async () => {
		await drag({ xfrm: box(100, 300, 400, 0), line: true }, [500, 300], [500, 200])
		expect(shownAt(0, 0)).toEqual([100, 300])
		expect(shownAt(400, 0)).toEqual([500, 200])

		// A px across the line stays a px.
		const [x, y] = shownAt(0, 100)

		expect(Math.hypot(x - 100, y - 300)).toBeCloseTo(100, 0)
		// The drop keeps the picture until the render has it.
		pointer("pointerup", 500, 200)
		await settle()
		expect(shownAt(400, 0)).toEqual([500, 200])
	})

	it("a vertical line too", async () => {
		await drag({ xfrm: box(300, 100, 0, 300), line: true }, [300, 400], [340, 400])
		expect(shownAt(0, 0)).toEqual([300, 100])
		expect(shownAt(0, 300)).toEqual([340, 400])
	})

	it("an end dragged past the other flips the picture with its outline", async () => {
		await drag({ xfrm: box(100, 300, 200, 100), line: true }, [300, 400], [300, 200])
		expect(paths()[1]).toBe("M100.0 300.0L300.0 200.0")
		expect(shownAt(0, 0)).toEqual([100, 300])
		expect(shownAt(200, 100)).toEqual([300, 200])
	})

	it("a bent connector keeps its box's picture, mirrored where it flips", async () => {
		const path = [0, 0, 100, 0, 100, 100, 200, 100]

		await drag({ xfrm: box(100, 300, 200, 100), line: true, path }, [300, 400], [300, 200])
		expect(shownAt(0, 0)).toEqual([100, 300])
		expect(shownAt(100, 0)).toEqual([200, 300])
		expect(shownAt(200, 100)).toEqual([300, 200])
	})

	it("a bent connector painted flat shows its outline alone", async () => {
		await drag({ xfrm: box(100, 300, 400, 0), line: true, path: [0, 0, 400, 0] }, [500, 300], [500, 200])
		expect(painted()).toBe("matrix(0,0,0,0,0,0)")
	})

	it("so does one painted almost flat, once its legs would show as bands", async () => {
		await drag({ xfrm: box(100, 300, 400, 2), line: true, path: [0, 0, 200, 0, 200, 2, 400, 2] }, [500, 302], [500, 306])
		expect(shownAt(400, 2)).toEqual([500, 306])
		pointer("pointermove", 500, 400)
		await vi.waitFor(() => {
			expect(painted()).toBe("matrix(0,0,0,0,0,0)")
		})
	})

	it("a move only places it elsewhere", async () => {
		await drag({ xfrm: box(100, 300, 400, 0), line: true }, [300, 300], [300, 340])
		expect(painted()).toBe("matrix(1,0,0,1,100,340)")
	})
})

describe("a click on a resize handle", () => {
	const GRID = { grid: { cx: 8 * EMU, cy: 8 * EMU, snap: true } } as Partial<ShapeEditLayerProps>

	it.each([
		["still", 0],
		["with a pixel or two of jitter", 2]
	])("%s, resizes nothing on a grid or by another shape's edge", async (_name, jitter) => {
		for (const [shapes, extra] of [
			[[{ xfrm: box(101, 103, 203, 101) }], GRID],
			[[{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(304, 300, 100, 100) }], {}]
		] as const) {
			mount(shapes, extra)
			act(() => {
				selection.set([2])
			})

			const { x, y, cx, cy } = shapes[0].xfrm
			const [right, bottom] = [(x + cx) / EMU, (y + cy) / EMU]
			const [, outline] = paths()

			pointer("pointerdown", right, bottom)
			pointer("pointermove", right + jitter, bottom)
			pointer("pointerup", right + jitter, bottom)
			await settle()
			expect(ops).toEqual([])
			expect(paths()[1]).toBe(outline)
			act(() => {
				root.unmount()
			})
		}

		mount([])
	})

	it("a drag still snaps, back near the press too, and with no move reported before the release", async () => {
		mount([{ xfrm: box(101, 103, 203, 101) }], GRID)
		act(() => {
			selection.set([2])
		})
		pointer("pointerdown", 304, 204)
		pointer("pointermove", 330, 204)
		pointer("pointerup", 305, 204)
		pointer("pointerdown", 304, 208)
		pointer("pointerup", 322, 208)
		await settle()
		expect(ops).toMatchObject([
			{ kind: "setXfrm", xfrm: { cx: 203 * EMU } },
			{ kind: "setXfrm", xfrm: { cx: 219 * EMU } }
		])
	})
})

describe("a drop the next render does not show yet, across slides", () => {
	const next = slideRef(300)
	const shapes = [{ xfrm: box(100, 100, 200, 100) }]
	const others = [{ xfrm: box(600, 400, 50, 50) }]
	const drop = (): void => {
		click(150, 150)
		pointer("pointerdown", 150, 150)
		pointer("pointermove", 250, 200)
		pointer("pointerup", 350, 250)
	}
	const nudge = async (): Promise<void> => {
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", code: "ArrowRight" }))
		})
		await settle()
	}

	it("is not applied to another slide's shape of the same id", async () => {
		mount(shapes)
		drop()
		await settle()
		show(renderOf(others, next))
		await settle()
		expect(painted()).toBe("")
		click(620, 420)
		expect(paths()[1]).toBe("M600.0 400.0L650.0 400.0L650.0 450.0L600.0 450.0Z")
		await nudge()
		expect(ops[1]).toEqual({ family: "shape", kind: "setXfrm", target: { slide: next, id: 2 }, xfrm: box(601, 400, 50, 50) })
	})

	it("is still there when the slide comes back before its render, and goes once a later render lacks it", async () => {
		const first = renderOf(shapes)

		mount(shapes)
		show(first)
		drop()
		await settle()
		show(renderOf(others, next))
		await settle()
		show(first)
		await settle()
		expect(painted()).toBe("matrix(1,0,0,1,300,200)")

		show(renderOf(others, next))
		await settle()
		show(renderOf(shapes))
		await settle()
		expect(painted()).toBe("")
	})

	it("a render of the other slide in the middle of a drag there leaves Escape the picture to put back", async () => {
		mount(shapes)
		drop()
		await settle()
		show(renderOf(others, next))
		await settle()
		click(620, 420)
		pointer("pointerdown", 620, 420)
		pointer("pointermove", 660, 440)
		await vi.waitFor(() => {
			expect(painted()).toBe("matrix(1,0,0,1,640,420)")
		})
		update(renderOf(others, next))
		pointer("pointermove", 670, 440)
		await vi.waitFor(() => {
			expect(painted()).toBe("matrix(1,0,0,1,650,420)")
		})
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape", code: "Escape" }))
		})
		expect(painted()).toBe("")
	})

	it("refused after the switch, leaves what was dropped on the other slide", async () => {
		const answers: ((result: CommandResult) => void)[] = []
		const command = (op: DeckOp): Promise<CommandResult> => {
			ops.push(op)

			return new Promise(resolve => answers.push(resolve))
		}

		mount(shapes, { command })
		drop()
		show(renderOf(others, next), { command })
		await settle()
		click(620, 420)
		await nudge()
		expect(painted()).toBe("matrix(1,0,0,1,601,400)")
		await act(async () => {
			answers[0]?.({ ok: false, refusal: "locked" })
			await Promise.resolve()
		})
		expect(painted()).toBe("matrix(1,0,0,1,601,400)")
		await nudge()
		expect(ops[2]).toMatchObject({ xfrm: { x: 602 * EMU } })
	})
})

describe("what the selection's frames are drawn in", () => {
	it("the object frame's colours, never the text highlight's, over a light line that follows a drag", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)

		const strokes = [...layer().querySelectorAll("path, rect")].map(part => part.getAttribute("stroke") ?? "")

		expect(strokes.some(stroke => stroke.includes("--fo-selection"))).toBe(false)

		const [halo, outline] = [...layer().querySelectorAll("path")].slice(1)

		expect(halo?.hasAttribute("data-fo-halo")).toBe(true)
		expect(outline?.getAttribute("stroke")).toContain("--fo-object-frame")
		expect(halo?.getAttribute("d")).toBe(outline?.getAttribute("d"))
		pointer("pointerdown", 150, 150)
		pointer("pointermove", 250, 190)
		await vi.waitFor(() => {
			expect(outline?.getAttribute("d")).toContain("M200.0 140.0")
		})
		expect(halo?.getAttribute("d")).toBe(outline?.getAttribute("d"))
	})

	it("a line's colour stays in sight: no light line under its outline", () => {
		mount([{ xfrm: box(100, 300, 400, 0), line: true }])
		click(300, 300)
		expect(paths()[1]).not.toBe("")
		expect(layer().querySelector("path[data-fo-halo]")?.getAttribute("d")).toBe("")
	})

	it("a line with no end handles to mark it has the light line", () => {
		const frame = (): readonly (string | null | undefined)[] => {
			const [halo, outline] = [...layer().querySelectorAll("path")].slice(1)

			return [halo?.getAttribute("d"), outline?.getAttribute("d"), outline?.getAttribute("stroke-opacity")]
		}

		mount([{ xfrm: box(100, 300, 400, 0), line: true, locks: { noResize: true } }])
		click(300, 300)
		expect(frame()).toEqual(["M100.0 300.0L500.0 300.0", "M100.0 300.0L500.0 300.0", "1"])
		act(() => {
			root.unmount()
		})
		// More of them than show handles.
		mount(Array.from({ length: HANDLES_LIMIT + 1 }, (_line, index) => ({ xfrm: box(100, 10 + 5 * index, 400, 0), line: true })))
		act(() => {
			selection.set(Array.from({ length: HANDLES_LIMIT + 1 }, (_line, index) => index + 2))
		})
		expect(paths()[3]).toBe("")

		const [halo, outline, opacity] = frame()

		expect(halo).not.toBe("")
		expect(halo).toBe(outline)
		expect(opacity).toBe("1")
	})

	describe("an outline with no picture under it has a light line too", () => {
		const parts = (): readonly (Element | undefined)[] => [...layer().querySelectorAll("path")].slice(1, 3)
		const lines = (): readonly (string | null | undefined)[] => parts().map(part => part?.getAttribute("d"))
		const opacity = (): string | null | undefined => parts()[1]?.getAttribute("stroke-opacity")
		const FLAT = { xfrm: box(100, 300, 400, 0), line: true, path: [0, 0, 400, 0] } as const
		const RAISED = "M100.0 300.0L500.0 200.0"
		const ON_THE_LINE = ["", "M100.0 300.0L500.0 300.0"]
		const raise = async (): Promise<void> => {
			mount([FLAT])
			act(() => {
				selection.set([2])
			})
			expect(lines()).toEqual(ON_THE_LINE)
			expect(opacity()).toBe("0.35")
			pointer("pointerdown", 500, 300)
			pointer("pointermove", 500, 200)
			await vi.waitFor(() => {
				expect(lines()).toEqual([RAISED, RAISED])
			})
			expect(opacity()).toBe("1")
		}

		it("the one an adjust handle gives", async () => {
			mount([{ xfrm: box(100, 100, 200, 100), adjust: { kind: "preset", preset: "roundRect", guides: [] } }])
			click(150, 150)

			const [, before] = lines()

			pointer("pointerdown", 116.7, 100)
			pointer("pointermove", 140, 100)
			await vi.waitFor(() => {
				expect(lines()[1]).not.toBe(before)
			})
			expect(lines()[0]).toBe(lines()[1])
		})

		it("a connector's whose picture cannot follow, until the render has it", async () => {
			await raise()
			pointer("pointerup", 500, 200)
			await settle()
			expect(lines()).toEqual([RAISED, RAISED])
			expect(opacity()).toBe("1")
			show(renderOf([{ xfrm: { ...box(100, 200, 400, 100), flipV: true }, line: true, path: [0, 0, 400, 100] }]))
			await settle()
			expect(lines()).toEqual(["", RAISED])
			expect(opacity()).toBe("0.35")
		})

		it("not once it is back on its picture, by Escape or a drop where it was", async () => {
			await raise()
			act(() => {
				layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape", code: "Escape" }))
			})
			expect(lines()).toEqual(ON_THE_LINE)
			expect(opacity()).toBe("0.35")
			act(() => {
				root.unmount()
			})
			await raise()
			pointer("pointerup", 500, 300)
			await settle()
			expect(ops).toEqual([])
			expect(lines()).toEqual(ON_THE_LINE)
			expect(opacity()).toBe("0.35")
		})

		it("a copy's, dragged off its line", async () => {
			vi.spyOn(navigator, "userAgent", "get").mockReturnValue(LINUX_AGENT)
			mount([{ xfrm: box(100, 300, 400, 0), line: true }])
			act(() => {
				selection.set([2])
			})
			pointer("pointerdown", 300, 300, { ctrlKey: true })
			pointer("pointermove", 300, 340, { ctrlKey: true })
			await vi.waitFor(() => {
				expect(lines()).toEqual(["M100.0 340.0L500.0 340.0", "M100.0 340.0L500.0 340.0"])
			})
			pointer("pointerup", 300, 340, { ctrlKey: true })
			await settle()
			expect(lines()).toEqual(ON_THE_LINE)
		})
	})

	it("the marquee's light dashes go with it", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])

		const [marquee, halo] = [...layer().querySelectorAll("rect")]

		pointer("pointerdown", 50, 50)
		pointer("pointermove", 400, 300)
		await vi.waitFor(() => {
			expect(marquee?.style.display).toBe("")
		})
		expect(halo?.style.display).toBe("")
		expect(["x", "y", "width", "height"].map(name => halo?.getAttribute(name))).toEqual(["50", "50", "350", "250"])
		pointer("pointerup", 400, 300)
		expect(halo?.style.display).toBe("none")
	})
})

describe("where keyboard focus shows", () => {
	const empty = (): boolean => layer().hasAttribute("data-fo-empty")
	const press = (key: string): void => {
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, code: key }))
		})
	}

	it("the layer says it draws no selection, but not to a pointer", () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		expect(empty()).toBe(true)
		press("Tab")
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(empty()).toBe(false)
		press("Escape")
		expect(empty()).toBe(true)
		// A press on the empty slide: neither its marquee nor what is left after it.
		pointer("pointerdown", 700, 400)
		expect(empty()).toBe(false)
		pointer("pointerup", 700, 400)
		expect(empty()).toBe(false)
		press("Escape")
		expect(empty()).toBe(true)
	})
})

describe("the keys at a zoom", () => {
	// A 400×300 px view of the slide, scrolled to its top left.
	const zoomed = (shapes: readonly Shape[]): HTMLElement => {
		const view = document.createElement("div")

		view.dataset["foZoomed"] = ""
		host.replaceWith(view)
		view.append(host)
		mount(shapes)
		Object.defineProperty(view, "clientWidth", { value: 400 })
		Object.defineProperty(view, "clientHeight", { value: 300 })
		vi.spyOn(view, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0 } as DOMRect)
		vi.spyOn(layer(), "getBoundingClientRect").mockImplementation(
			() => ({ left: -HIT_MARGIN_PX - view.scrollLeft, top: -HIT_MARGIN_PX - view.scrollTop }) as DOMRect
		)

		return view
	}
	const press = async (key: string): Promise<void> => {
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, code: key }))
		})
		await settle()
	}

	it("Tab and a nudge scroll what they select or move into view, a click does not", async () => {
		const view = zoomed([{ xfrm: box(50, 50, 100, 50) }, { xfrm: box(600, 400, 100, 50) }])

		await press("Tab")
		expect([view.scrollLeft, view.scrollTop]).toEqual([0, 0])
		await press("Tab")
		// Its far edges and their handles at the view's.
		expect([view.scrollLeft, view.scrollTop]).toEqual([332, 182])
		await press("ArrowRight")
		expect([view.scrollLeft, view.scrollTop]).toEqual([333, 182])
		view.scrollLeft = 0
		view.scrollTop = 0
		click(100, 75)
		click(395, 295)
		expect([view.scrollLeft, view.scrollTop]).toEqual([0, 0])
	})

	it("a shape larger than the view stays put under it", async () => {
		const view = zoomed([{ xfrm: box(100, 100, 800, 400) }])

		await press("Tab")
		expect([view.scrollLeft, view.scrollTop]).toEqual([68, 68])
		view.scrollLeft = 200
		await press("ArrowRight")
		await press("ArrowLeft")
		expect([view.scrollLeft, view.scrollTop]).toEqual([200, 68])
	})
})

describe("the canvas layer's keys", () => {
	it("describes how to leave the canvas, since Tab moves between shapes", () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])

		const described = layer().getAttribute("aria-describedby")

		expect(described).not.toBeNull()
		expect(host.ownerDocument.getElementById(described ?? "")?.textContent).toBe("Press F6 to go to the ribbon.")
	})

	it("ungroups every selected group as one op", async () => {
		mount([
			{ xfrm: box(100, 100, 200, 100), role: "group" },
			{ xfrm: box(400, 100, 200, 100), role: "group" }
		])
		act(() => {
			selection.set([2, 3])
		})
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "U", code: "KeyU", shiftKey: true, ...mod() }))
		})
		await settle()
		expect(ops).toEqual([
			{
				family: "batch",
				kind: "batch",
				ops: [
					{ family: "shape", kind: "ungroup", slide: ref, group: 2 },
					{ family: "shape", kind: "ungroup", slide: ref, group: 3 }
				]
			}
		])
	})

	it("Mod+D duplicates the selected objects back to front and stops the key there (not the slide's)", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(400, 100, 200, 100) }])
		act(() => {
			selection.set([3, 2])
		})

		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "d", code: "KeyD", ...mod() })

		act(() => {
			layer().dispatchEvent(event)
		})
		await settle()
		expect(event.defaultPrevented).toBe(true)
		expect(ops).toEqual([{ family: "shape", kind: "duplicate", slide: ref, shapes: [2, 3], dx: 10 * EMU, dy: 10 * EMU }])
		// Compared at every level (the slide's is 0).
		expect(selection.getSnapshot().pending?.before).toEqual(new Set(["0:2", "0:3"]))
	})

	it("Escape during a marquee hides it and keeps the release from selecting", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])

		const marquee = (): SVGRectElement | null => layer().querySelector("rect")

		pointer("pointerdown", 50, 50)
		pointer("pointermove", 600, 300)
		await vi.waitFor(() => {
			expect(marquee()?.style.display).toBe("")
		})

		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape", code: "Escape" })

		act(() => {
			layer().dispatchEvent(event)
		})
		expect(event.defaultPrevented).toBe(true)
		expect(marquee()?.style.display).toBe("none")
		pointer("pointermove", 650, 320)
		pointer("pointerup", 650, 320)
		await settle()
		expect(marquee()?.style.display).toBe("none")
		expect(selection.getSnapshot().ids).toEqual([])
		expect(ops).toEqual([])
	})

	it("Escape during a move drag puts the shape back and the release sends no op", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)

		const [, outline] = paths()
		const painted = (): string | undefined => host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.transform

		pointer("pointerdown", 150, 150)
		pointer("pointermove", 230, 190)
		await vi.waitFor(() => {
			expect(painted()).not.toBe("")
		})

		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape", code: "Escape" })

		act(() => {
			layer().dispatchEvent(event)
		})
		expect(event.defaultPrevented).toBe(true)
		expect(painted()).toBe("")
		expect(paths()[0]).toBe("")
		expect(paths()[1]).toBe(outline)
		pointer("pointerup", 250, 200)
		await settle()
		expect(ops).toEqual([])
		expect(selection.getSnapshot().ids).toEqual([2])
	})

	it("Alt+Right turns the selection 15° clockwise, Alt+Left back; a shape locked against turning stays", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(400, 100, 200, 100), locks: { noRot: true } }])
		act(() => {
			selection.set([2, 3])
		})
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", code: "ArrowRight", altKey: true }))
		})
		await settle()
		expect(ops).toEqual([
			{ family: "shape", kind: "setXfrm", target: { slide: ref, id: 2 }, xfrm: { ...box(100, 100, 200, 100), rot: 900_000 } }
		])
	})
})

// The drag modifiers differ by platform: on a Mac, Option copies and Cmd turns snapping off; elsewhere Ctrl copies and
// Alt turns snapping off.
describe.each([
	{ platform: "other", agent: LINUX_AGENT, copyKey: "Control", copy: { ctrlKey: true }, free: { altKey: true } },
	{ platform: "Apple", agent: MAC_AGENT, copyKey: "Alt", copy: { altKey: true }, free: { metaKey: true } }
])("the canvas layer's drag modifiers ($platform)", ({ agent, copyKey, copy, free }) => {
	beforeEach(() => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent)
	})

	it("the copy modifier held from the press copies the selection to the drop and selects the copies; the originals stay", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }, { xfrm: box(400, 100, 200, 100) }])
		act(() => {
			selection.set([3, 2])
		})
		pointer("pointerdown", 150, 150, copy)
		pointer("pointermove", 200, 170, copy)
		pointer("pointerup", 250, 190, copy)
		await settle()
		expect(ops).toEqual([{ family: "shape", kind: "duplicate", slide: ref, shapes: [2, 3], dx: 100 * EMU, dy: 40 * EMU }])
		expect(selection.getSnapshot().pending?.before).toEqual(new Set(["0:2", "0:3"]))
		// The press on a selected shape with the modifier became a drag: it does not leave the selection.
		expect(selection.getSnapshot().ids).toEqual([3, 2])
	})

	it("the copy modifier pressed during a move drag shows the originals where they are and copies at the drop", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)
		pointer("pointerdown", 150, 150)
		pointer("pointermove", 200, 150)
		await vi.waitFor(() => {
			expect(host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.transform).not.toBe("")
		})
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: copyKey, ...copy }))
		})
		await vi.waitFor(() => {
			expect(host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.transform).toBe("")
		})
		pointer("pointerup", 200, 150, copy)
		await settle()
		expect(ops).toMatchObject([{ kind: "duplicate", shapes: [2], dx: 50 * EMU, dy: 0 }])
	})

	it("the snap override held through a move drag drops the shape where the pointer left it", async () => {
		mount([{ xfrm: box(100, 100, 100, 100) }, { xfrm: box(300, 300, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 150, 150, free)
		pointer("pointermove", 247, 150, free)
		pointer("pointerup", 247, 150, free)
		await settle()
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 197 * EMU, y: 100 * EMU } }])
	})
})

describe("the canvas layer's Mac Control copy", () => {
	beforeEach(() => {
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(MAC_AGENT)
	})

	it("Control pressed during a move drag copies at the drop", async () => {
		mount([{ xfrm: box(100, 100, 200, 100) }])
		click(150, 150)
		pointer("pointerdown", 150, 150)
		pointer("pointermove", 200, 150)
		await vi.waitFor(() => {
			expect(host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.transform).not.toBe("")
		})
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Control", ctrlKey: true }))
		})
		await vi.waitFor(() => {
			expect(host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.transform).toBe("")
		})
		pointer("pointerup", 200, 150, { ctrlKey: true })
		await settle()
		expect(ops).toMatchObject([{ kind: "duplicate", shapes: [2], dx: 50 * EMU, dy: 0 }])
	})
})

describe("the canvas layer's crop handles", () => {
	it("a cropping picture's handle crops it: its image clipped in place while dragged, one crop and box step at the drop", async () => {
		mount([{ xfrm: box(100, 100, 200, 100), role: "picture" }])
		click(150, 150)
		act(() => {
			selection.crop(2, undefined)
		})
		expect(host.querySelector("[data-fo-crop-marks]")?.getAttribute("d")).not.toBe("")

		// The light line under the marks, before and while they are dragged.
		const halo = (): string | null | undefined => host.querySelector("[data-fo-crop-marks]")?.previousElementSibling?.getAttribute("d")

		expect(halo()).toBe(host.querySelector("[data-fo-crop-marks]")?.getAttribute("d"))
		pointer("pointerdown", 100, 150)
		pointer("pointermove", 150, 150)
		await vi.waitFor(() => {
			expect(host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.clipPath).toContain("polygon(50.00px 0.00px")
		})
		expect(halo()).toBe(host.querySelector("[data-fo-crop-marks]")?.getAttribute("d"))
		// The image is not stretched to the new box.
		expect(host.querySelector<HTMLElement>("[data-fo-layer='0']")?.style.transform).toBe("")
		pointer("pointerup", 150, 150)
		await settle()
		expect(ops).toMatchObject([
			{
				family: "batch",
				ops: [
					{ family: "picture", kind: "crop", target: { id: 2 }, crop: { l: 25_000, r: 0, t: 0, b: 0 } },
					{ family: "shape", kind: "setXfrm", xfrm: { x: 150 * EMU, cx: 150 * EMU } }
				]
			}
		])
		expect(selection.getSnapshot().cropping).toEqual({ id: 2, crop: { l: 25_000, r: 0, t: 0, b: 0 } })
	})

	it("a crop handle's drag waits while a later render's crop is read again, then goes from the crop read", async () => {
		const shapes = [{ xfrm: box(100, 100, 200, 100), role: "picture" as const }]
		let answer: (crop: { l: number; t: number; r: number; b: number } | undefined) => void = () => undefined
		const read = vi.fn(() => new Promise<{ l: number; t: number; r: number; b: number } | undefined>(resolve => (answer = resolve)))

		mount(shapes)
		click(150, 150)
		act(() => {
			selection.crop(2, { l: 25_000, t: 0, r: 0, b: 0 }, read)
		})
		// An undo renders the slide again: the crop is read before a drag may go from it.
		act(() => {
			selection.reconcile(renderOf(shapes))
		})
		expect(selection.getSnapshot().cropping?.reading).toBe(true)
		pointer("pointerdown", 100, 150)
		pointer("pointermove", 150, 150)
		pointer("pointerup", 150, 150)
		await settle()
		expect(ops).toEqual([])

		await act(async () => {
			answer(undefined)
			await Promise.resolve()
		})
		expect(selection.getSnapshot().cropping).toEqual({ id: 2, crop: undefined })
		pointer("pointerdown", 100, 150)
		pointer("pointermove", 150, 150)
		pointer("pointerup", 150, 150)
		await settle()
		expect(ops).toMatchObject([
			{ family: "batch", ops: [{ kind: "crop", crop: { l: 25_000, r: 0, t: 0, b: 0 } }, { kind: "setXfrm" }] }
		])
	})

	it("Escape ends cropping and keeps the picture selected", () => {
		mount([{ xfrm: box(100, 100, 200, 100), role: "picture" }])
		click(150, 150)
		act(() => {
			selection.crop(2, undefined)
		})
		act(() => {
			layer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }))
		})
		expect(selection.getSnapshot()).toMatchObject({ ids: [2] })
		expect(selection.getSnapshot().cropping).toBeUndefined()
		expect(host.querySelector("[data-fo-crop-marks]")?.getAttribute("d")).toBe("")
	})
})

describe("fingers on a zoomed slide", () => {
	const SCREEN = { clientWidth: 400, clientHeight: 300 }
	const LARGE = { scrollWidth: 1000, scrollHeight: 600 }
	const first = { pointerType: "touch", isPrimary: true } as const
	const second = { pointerType: "touch", pointerId: 2 } as const
	let view: HTMLElement
	// Every scroll position written, and the frames not drawn yet.
	let writes: string[]
	let frames: FrameRequestCallback[]

	// The slide in a view of 400 × 300 px holding `sizes`; the view keeps its scroll inside its range, whole px only.
	function zoomed(shapes: readonly Shape[], sizes = LARGE, extra: Partial<ShapeEditLayerProps> = {}): void {
		view = document.createElement("div")
		view.dataset["foSlideView"] = ""
		view.dataset["foZoomed"] = ""
		host.replaceWith(view)
		view.append(host)

		for (const [name, value] of Object.entries({ ...SCREEN, ...sizes })) Object.defineProperty(view, name, { value })

		for (const [name, most] of [
			["scrollLeft", sizes.scrollWidth - SCREEN.clientWidth],
			["scrollTop", sizes.scrollHeight - SCREEN.clientHeight]
		] as const) {
			let at = 0

			Object.defineProperty(view, name, {
				get: () => at,
				set: (value: number) => {
					at = Math.trunc(Math.min(most, Math.max(0, value)))
					writes.push(name)
				}
			})
		}

		mount(shapes, extra)
	}

	const draw = (): void => {
		act(() => {
			for (const frame of frames.splice(0)) frame(0)
		})
	}
	const scroll = (): readonly [number, number] => [view.scrollLeft, view.scrollTop]
	const marquee = (): string => layer().querySelector("rect")?.style.display ?? ""

	beforeEach(() => {
		writes = []
		frames = []
		vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame))
		vi.stubGlobal("cancelAnimationFrame", () => {
			frames = []
		})
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
		view.remove()
	})

	it("one finger on empty slide scrolls the view, once a frame, and keeps the selection", () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 350, 250, first)
		expect(selection.getSnapshot().ids).toEqual([2])
		pointer("pointermove", 300, 230, first)
		pointer("pointermove", 250, 210, first)
		draw()
		expect(scroll()).toEqual([100, 40])
		expect(writes).toEqual(["scrollLeft", "scrollTop"])
		expect(marquee()).toBe("none")
		// Released before the last frame was drawn: the view still ends where the finger left it.
		pointer("pointermove", 240, 200, first)
		pointer("pointerup", 240, 200, first)
		draw()
		expect(scroll()).toEqual([110, 50])
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(ops).toEqual([])
	})

	it("a pan past an edge turns back with the finger at once, and fractions of a px add up", () => {
		zoomed([])
		pointer("pointerdown", 100, 100, first)
		pointer("pointermove", 300, 100, first)
		draw()
		expect(scroll()).toEqual([0, 0])
		pointer("pointermove", 280, 100, first)
		draw()
		expect(scroll()).toEqual([20, 0])

		for (let step = 1; step <= 4; step++) {
			pointer("pointermove", 280 - step * 0.5, 100, first)
			draw()
		}

		expect(scroll()).toEqual([22, 0])
	})

	it("a tap on empty slide clears the selection when the finger lifts", () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 350, 250, first)
		expect(selection.getSnapshot().ids).toEqual([2])
		pointer("pointerup", 351, 250, first)
		expect(selection.getSnapshot().ids).toEqual([])
	})

	it("a tap that rolls a little still clears the selection and scrolls nothing", () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 350, 250, first)
		pointer("pointermove", 346, 247, first)
		pointer("pointerup", 346, 247, first)
		draw()
		expect(selection.getSnapshot().ids).toEqual([])
		expect(scroll()).toEqual([0, 0])
	})

	it("a finger held on empty slide clears the selection before a long press opens the slide's menu", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 350, 250, first)
		act(() => {
			vi.advanceTimersByTime(499)
		})
		expect(selection.getSnapshot().ids).toEqual([])
	})

	it("two fingers scroll over a shape that fills the view: the press neither selects nor moves nor enters it", async () => {
		const entered = vi.fn()

		zoomed([{ xfrm: box(0, 0, 960, 540) }], LARGE, { onEnterText: entered })
		pointer("pointerdown", 200, 200, first)
		pointer("pointermove", 201, 200, first)
		pointer("pointerdown", 300, 200, second)
		pointer("pointermove", 150, 180, first)
		pointer("pointermove", 250, 180, second)
		draw()
		expect(scroll()).toEqual([50, 20])
		// One finger lifts: the other scrolls on.
		pointer("pointerup", 150, 180, first)
		pointer("pointermove", 240, 180, second)
		pointer("pointerup", 240, 180, second)
		draw()
		await settle()
		expect(scroll()).toEqual([60, 20])
		expect(selection.getSnapshot().ids).toEqual([])
		expect(ops).toEqual([])
		expect(entered).not.toHaveBeenCalled()

		// The next press is the layer's again.
		click(200, 200, first)
		expect(selection.getSnapshot().ids).toEqual([2])
	})

	it("a second finger drops a handle's press, but not a drag that runs", async () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		click(150, 150)
		pointer("pointerdown", 200, 200, first)
		pointer("pointerdown", 300, 200, second)
		pointer("pointermove", 180, 200, first)
		pointer("pointermove", 280, 200, second)
		pointer("pointerup", 180, 200, first)
		pointer("pointerup", 280, 200, second)
		draw()
		await settle()
		expect(scroll()).toEqual([20, 0])
		expect(ops).toEqual([])

		pointer("pointerdown", 150, 150, first)
		pointer("pointermove", 160, 150, first)
		pointer("pointerdown", 300, 200, second)
		pointer("pointermove", 200, 200, second)
		pointer("pointerup", 200, 200, second)
		pointer("pointerup", 170, 150, first)
		draw()
		await settle()
		expect(scroll()).toEqual([20, 0])
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 120 * EMU } }])
	})

	it("two fingers scroll over the open text box, unless the first already selects its text", () => {
		zoomed([{ xfrm: box(0, 0, 960, 540) }])

		const text = document.createElement("div")
		const heard: string[] = []
		const finger = (type: string, x: number, init: PointerEventInit): void => {
			text.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: 100, ...init }))
		}

		text.className = "fo-text-edit-box"
		text.addEventListener("pointermove", event => heard.push(String(event.pointerId)))
		host.append(text)
		finger("pointerdown", 200, first)
		finger("pointerdown", 300, second)
		finger("pointermove", 150, first)
		finger("pointermove", 250, second)
		draw()
		expect(scroll()).toEqual([50, 0])
		expect(heard).toEqual([])
		finger("pointerup", 150, first)
		finger("pointerup", 250, second)

		finger("pointerdown", 200, first)
		finger("pointermove", 150, first)
		finger("pointerdown", 300, second)
		finger("pointermove", 100, first)
		draw()
		expect(scroll()).toEqual([50, 0])
		expect(heard).toEqual(["1", "1"])
	})

	it("a finger beside a pen that drags a shape scrolls nothing", async () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		pointer("pointerdown", 150, 150, { pointerId: 9, pointerType: "pen" })
		pointer("pointerdown", 350, 250, first)
		pointer("pointerdown", 380, 250, second)
		pointer("pointermove", 250, 250, first)
		pointer("pointermove", 280, 250, second)
		pointer("pointermove", 170, 150, { pointerId: 9, pointerType: "pen" })
		pointer("pointerup", 170, 150, { pointerId: 9, pointerType: "pen" })
		draw()
		await settle()
		expect(scroll()).toEqual([0, 0])
		expect(ops).toMatchObject([{ kind: "setXfrm", xfrm: { x: 120 * EMU } }])
	})

	it("a finger beside a guide's drag scrolls nothing, and pans again once the guide is let go", () => {
		zoomed([])

		const overlay = layer().parentElement as HTMLElement
		const aids = createRoot(document.createElement("div"))
		const moved = vi.fn()

		act(() => {
			aids.render(
				createPortal(
					<SlideViewAids
						size={{ cx: 960 * EMU, cy: 540 * EMU }}
						scale={1}
						guides={[{ axis: "x", at: 100 * EMU }]}
						onGuidesChange={moved}
						labels={{ vertical: "Vertical", horizontal: "Horizontal", position: () => "" }}
					/>,
					overlay
				)
			)
		})

		for (const [holding, beside] of [
			[first, second],
			[{ pointerId: 9, pointerType: "pen" }, first]
		] as const) {
			const drag = (type: string, x: number): void => {
				act(() => {
					overlay
						.querySelector("[data-fo-guide]")
						?.dispatchEvent(
							new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: 50, ...holding })
						)
				})
			}

			pointer("pointerdown", 100, 50, holding)
			drag("pointermove", 120)
			pointer("pointerdown", 350, 250, beside)
			pointer("pointermove", 250, 200, beside)
			pointer("pointerup", 250, 200, beside)
			draw()
			expect(scroll()).toEqual([0, 0])
			drag("pointerup", 120)
			expect(moved).toHaveBeenLastCalledWith([{ axis: "x", at: 120 * EMU }])
		}

		expect(moved).toHaveBeenCalledTimes(2)
		pointer("pointerdown", 350, 250, first)
		pointer("pointermove", 300, 250, first)
		draw()
		expect(scroll()).toEqual([50, 0])
		act(() => {
			aids.unmount()
		})
	})

	it("fingers that scrolled the slide do not paint with the Format Painter; the next tap does", async () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }, { xfrm: box(300, 100, 100, 100) }])
		click(150, 150)

		const body = document.createElement("div")
		const run = vi.fn()
		let active: unknown
		const text = {
			get active() {
				return active
			},
			subscribe: () => () => undefined
		} as unknown as TextEditing
		const painter = createFormatPainter(text)
		const painting: FormatPainterHost = {
			session: {
				textSeed: shape =>
					Promise.resolve({
						shape,
						body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Text", rPr: {} }] }] },
						chain: [],
						resolved: [{ pPr: {}, runs: [{ b: true }] }]
					} as unknown as TextSeed)
			},
			text,
			targets: () => ({ shapes: selection.getSnapshot().ids.map(id => ({ slide: ref, id })), entersText: false }),
			command: op => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: 1, dirty: true } as CommandResult)
			}
		}
		// A panning finger is captured by the view, which its release then goes to.
		const release = (init: PointerEventInit): void => {
			view.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, ...init }))
		}
		// The painter paints in a task after the release.
		const painted = async (): Promise<void> => {
			await act(() => new Promise(resolve => setTimeout(resolve, 5)))
		}

		body.dataset["foTextEditor"] = ""
		body.className = "fo-text-edit-box"
		host.append(body)
		expect(await painter.copy(painting)).toBe(true)

		pointer("pointerdown", 350, 250, first)
		pointer("pointermove", 300, 250, first)
		release(first)
		await painted()
		expect(scroll()).toEqual([50, 0])
		expect(painter.mode).toBe("once")

		pointer("pointerdown", 350, 150, first)
		pointer("pointerdown", 380, 150, second)
		release(second)
		release(first)
		await painted()
		expect(painter.mode).toBe("once")

		active = { run, defaults: {} }
		for (const init of [first, second])
			body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, ...init }))

		release(first)
		release(second)
		await painted()
		active = undefined
		expect(run).not.toHaveBeenCalled()
		expect(painter.mode).toBe("once")
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(ops).toEqual([])

		click(350, 150, first)
		await painted()
		expect(ops).toMatchObject([{ kind: "setText", target: { id: 3 } }])
		expect(painter.mode).toBe("off")
	})

	it("draws the marquee with a mouse or a pen, and with a finger where nothing is out of view", () => {
		for (const [sizes, init] of [
			[LARGE, { pointerType: "mouse" }],
			[LARGE, { pointerType: "pen" }],
			[{ scrollWidth: 400, scrollHeight: 300 }, first]
		] as const) {
			zoomed([{ xfrm: box(100, 100, 100, 100) }], sizes)
			pointer("pointerdown", 50, 50, init)
			pointer("pointermove", 250, 250, init)
			draw()
			expect(marquee()).toBe("")
			pointer("pointerup", 250, 250, init)
			expect(selection.getSnapshot().ids).toEqual([2])
			expect(scroll()).toEqual([0, 0])
			act(() => {
				selection.clear()
				root.unmount()
			})
			view.replaceWith(host)
		}

		mount([])
	})

	it("at Fit a finger draws the marquee", () => {
		zoomed([{ xfrm: box(100, 100, 100, 100) }])
		delete view.dataset["foZoomed"]
		pointer("pointerdown", 50, 50, first)
		pointer("pointermove", 250, 250, first)
		pointer("pointerup", 250, 250, first)
		expect(selection.getSnapshot().ids).toEqual([2])
		expect(scroll()).toEqual([0, 0])
	})
})
