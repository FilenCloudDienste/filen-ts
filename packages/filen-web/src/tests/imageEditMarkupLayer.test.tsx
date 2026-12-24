// @vitest-environment jsdom

import { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import type { MarkupItem } from "@/features/preview/imageEdit/types"
import type { Crop } from "@/features/preview/imageEdit/lib/recipe"
import { CropOverlay } from "@/features/preview/imageEdit/components/cropOverlay"
import { MarkupLayer } from "@/features/preview/imageEdit/components/markupLayer"
import type { MarkupTool } from "@/features/preview/imageEdit/components/markupStyle"

// The drawing layer and the crop frame under pointers: a tap commits one point, the live arrow wears the committed
// one's head, a gesture belongs to the pointer that began it, and a text edit cut off mid-composition does not keep the
// next one out of a save.

const FRAME = { left: 0, top: 0, width: 400, height: 300 }
const COLOR = "#ef4444"

type Flush = () => readonly MarkupItem[] | null

interface DrawnShape {
	kind: "stroke" | "fill"
	points: (readonly [number, number])[]
	closed: boolean
	style: string
}

function liveContext() {
	const shapes: DrawnShape[] = []
	let points: (readonly [number, number])[] = []
	let closed = false
	const context = {
		strokeStyle: "",
		fillStyle: "",
		lineWidth: 1,
		setTransform: vi.fn(),
		clearRect: () => {
			shapes.length = 0
		},
		beginPath: () => {
			points = []
			closed = false
		},
		moveTo: (x: number, y: number) => points.push([x, y]),
		lineTo: (x: number, y: number) => points.push([x, y]),
		closePath: () => {
			closed = true
		},
		stroke: () => shapes.push({ kind: "stroke", points, closed, style: context.strokeStyle }),
		fill: () => shapes.push({ kind: "fill", points, closed, style: context.fillStyle }),
		measureText: (text: string) => ({ width: text.length * 10 })
	}

	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D)

	return shapes
}

function mountLayer(tool: MarkupTool) {
	const committed: { current: readonly MarkupItem[] } = { current: [] }
	const flush: { current: Flush | null } = { current: null }

	function Host() {
		const [markup, setMarkup] = useState<readonly MarkupItem[]>([])
		const flushRef = useRef<Flush | null>(null)

		return (
			<MarkupLayer
				frame={FRAME}
				mapping={{ toSource: (x, y) => [x, y], toScreen: (x, y) => [x, y], scale: 1 }}
				longerSide={1000}
				markup={markup}
				tool={tool}
				color={COLOR}
				width={1}
				onCommit={next => {
					committed.current = next
					setMarkup(next)
				}}
				onEditingChange={() => {
					flush.current = () => flushRef.current?.() ?? null
				}}
				flushRef={flushRef}
				onPendingTextChange={() => undefined}
			/>
		)
	}

	render(<Host />)

	return { committed, flush, surface: screen.getByRole("application", { name: "Drawing surface" }) }
}

function down(element: Element, pointerId: number, clientX: number, clientY: number): void {
	fireEvent.pointerDown(element, { button: 0, pointerId, clientX, clientY })
}

function move(element: Element, pointerId: number, clientX: number, clientY: number): void {
	fireEvent.pointerMove(element, { pointerId, clientX, clientY })
}

beforeEach(() => {
	Element.prototype.setPointerCapture = vi.fn()
	Element.prototype.releasePointerCapture = vi.fn()
	Element.prototype.hasPointerCapture = vi.fn(() => true)
	liveContext()
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("MarkupLayer", () => {
	it("commits a tap as its one point", () => {
		const { committed, surface } = mountLayer("pen")

		down(surface, 1, 10, 20)
		fireEvent.pointerUp(surface, { pointerId: 1, clientX: 10, clientY: 20 })

		expect(committed.current).toMatchObject([{ kind: "pen", points: [10, 20] }])
	})

	it("draws the live arrow as it is committed: the shaft up to a filled head", () => {
		const shapes = liveContext()
		const { surface } = mountLayer("arrow")

		down(surface, 1, 0, 0)
		move(surface, 1, 200, 0)

		// A stroke 8 px wide: the head is 32 px long and 20 px to each side.
		expect(shapes).toEqual([
			{
				kind: "stroke",
				points: [
					[0, 0],
					[168, 0]
				],
				closed: false,
				style: COLOR
			},
			{
				kind: "fill",
				points: [
					[200, 0],
					[168, 20],
					[168, -20]
				],
				closed: true,
				style: COLOR
			}
		])
	})

	it("keeps a stroke to the pointer that began it", () => {
		const { committed, surface } = mountLayer("pen")

		down(surface, 1, 10, 10)
		move(surface, 1, 20, 10)
		down(surface, 2, 300, 200)
		move(surface, 2, 310, 200)
		move(surface, 1, 30, 10)
		fireEvent.pointerUp(surface, { pointerId: 2, clientX: 310, clientY: 200 })
		move(surface, 1, 40, 10)
		down(surface, 3, 300, 200)
		fireEvent.pointerCancel(surface, { pointerId: 3 })
		fireEvent.pointerUp(surface, { pointerId: 1, clientX: 40, clientY: 10 })

		expect(committed.current).toMatchObject([{ points: [10, 10, 20, 10, 30, 10, 40, 10] }])

		// The next pointer draws again.
		down(surface, 4, 50, 50)
		move(surface, 4, 60, 50)
		fireEvent.pointerUp(surface, { pointerId: 4, clientX: 60, clientY: 50 })
		expect(committed.current).toHaveLength(2)
	})

	it("starts over when the same pointer goes down again, and frees the surface when its capture is lost", () => {
		const { committed, surface } = mountLayer("pen")

		down(surface, 1, 10, 10)
		move(surface, 1, 20, 10)
		down(surface, 1, 100, 100)
		move(surface, 1, 110, 100)
		fireEvent.lostPointerCapture(surface, { pointerId: 1 })
		expect(committed.current).toEqual([])

		down(surface, 2, 50, 50)
		down(surface, 2, 60, 60)
		fireEvent.pointerUp(surface, { pointerId: 2, clientX: 60, clientY: 60 })
		expect(committed.current).toMatchObject([{ points: [60, 60] }])
	})

	it("flushes a text typed after one whose field went away mid-composition", () => {
		const { committed, flush, surface } = mountLayer("text")
		const field = (): HTMLElement => screen.getByRole("textbox", { name: "Text on the image" })

		down(surface, 1, 20, 30)
		fireEvent.compositionStart(field())
		fireEvent.change(field(), { target: { value: "안녕" } })
		// A tap beside the field, or the window losing focus: the field goes before the composition ends.
		fireEvent.blur(field())
		expect(committed.current).toMatchObject([{ text: "안녕" }])

		down(surface, 2, 200, 200)
		fireEvent.change(field(), { target: { value: "Paid" } })

		let flushed: readonly MarkupItem[] | null = null

		act(() => {
			flushed = flush.current?.() ?? null
		})
		expect(flushed).toMatchObject([{ text: "안녕" }, { text: "Paid" }])
	})
})

describe("CropOverlay", () => {
	it("keeps a drag to the pointer that began it", () => {
		const onCommit = vi.fn<(crop: Crop, coalesceKey: string | undefined) => void>()

		vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 400, height: 400 } as DOMRect)
		render(
			<CropOverlay
				frame={FRAME}
				crop={{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }}
				ratio={null}
				onCommit={onCommit}
			/>
		)

		const area = screen.getByRole("group", { name: "Crop area" })

		down(area, 1, 100, 100)
		move(area, 1, 140, 100)
		expect(area.style.left).toBe("35%")

		down(area, 2, 300, 300)
		move(area, 2, 200, 300)
		expect(area.style.left).toBe("35%")

		fireEvent.pointerCancel(area, { pointerId: 2 })
		expect(area.style.left).toBe("35%")
		expect(area.hasAttribute("data-adjusting")).toBe(true)

		down(area, 3, 300, 300)
		fireEvent.pointerUp(area, { pointerId: 3, clientX: 200, clientY: 300 })
		expect(onCommit).not.toHaveBeenCalled()

		fireEvent.pointerUp(area, { pointerId: 1, clientX: 180, clientY: 100 })
		expect(onCommit).toHaveBeenCalledTimes(1)
		expect(onCommit.mock.calls[0]?.[0]).toMatchObject({ x: 0.45, y: 0.25 })
	})

	it("puts the frame back when the drag's capture is lost, and takes the next pointer", () => {
		const onCommit = vi.fn<(crop: Crop, coalesceKey: string | undefined) => void>()

		vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 400, height: 400 } as DOMRect)
		render(
			<CropOverlay
				frame={FRAME}
				crop={{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }}
				ratio={null}
				onCommit={onCommit}
			/>
		)

		const area = screen.getByRole("group", { name: "Crop area" })

		down(area, 1, 100, 100)
		move(area, 1, 140, 100)
		// A touch is first captured by what it landed on, then by the overlay.
		fireEvent.lostPointerCapture(area, { pointerId: 1 })
		expect(area.style.left).toBe("35%")
		fireEvent.lostPointerCapture(area.parentElement ?? area, { pointerId: 1 })
		expect(area.style.left).toBe("25%")

		down(area, 2, 100, 100)
		fireEvent.pointerUp(area, { pointerId: 2, clientX: 140, clientY: 100 })
		expect(onCommit).toHaveBeenCalledTimes(1)
	})
})
