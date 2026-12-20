// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import { measureLabel } from "@filen/office/core/pdfedit/annotations"
import { PageViewport, type PdfEditSessionModel } from "@filen/office/react/pdfedit"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import {
	annotationLabel,
	deviceMeasureUnit,
	measureKindOf,
	placementToolKey,
	polyShapeOf,
	SHAPE_VARIANTS,
	TEXT_BOX_VARIANTS,
	type AnnotationMode
} from "@/features/pdf/annotations/annotationTools.logic"
import { PDF_TOOLS } from "@/features/pdf/tools"

// Polygons, polylines, clouds, callouts and measurements from the annotation layer: what each gesture and keyboard
// placement dispatches, and the tools and names that offer them.

vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`)
	})
}))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const { PdfAnnotationLayer } = await import("@/features/pdf/annotations/annotationLayer")
const { annotationStoreOf } = await import("@/features/pdf/annotations/annotationStore")

function viewerDocument(): PdfDomDocument {
	const page = { rotate: 0, getAnnotations: () => Promise.resolve([]), getTextContent: () => Promise.resolve({ items: [] }) }

	return { getPage: () => Promise.resolve(page) } as unknown as PdfDomDocument
}

function setup(mode: AnnotationMode, variant: string | null) {
	const commands: [string, unknown][] = []
	const swap = { warm: vi.fn() } as never
	const dispatch = (command: string, args: unknown) => {
		commands.push([command, args])

		return Promise.resolve({ state: { revision: 1 } })
	}
	// Text box commands lay their text out first in the engine; here they go straight to dispatch.
	const session = {
		dispatch,
		dispatchText: dispatch,
		getSnapshot: () => ({ state: { revision: 1 } })
	} as unknown as PdfEditSessionModel
	const finish = vi.fn()
	const context = fakeToolContext({
		swap,
		finish,
		edit: change => {
			void change(session)
		}
	})
	const view = render(
		<PdfAnnotationLayer
			mode={mode}
			context={context}
			page={0}
			viewport={new PageViewport({ viewBox: [0, 0, 600, 800], scale: 1, rotation: 0 })}
			widgets={null}
			editing={false}
			document={viewerDocument()}
			variant={variant}
		/>
	)

	return { commands, store: annotationStoreOf(swap), view, finish }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

async function layerOf(view: ReturnType<typeof setup>["view"]): Promise<HTMLElement> {
	await act(flush)

	const layer = view.container.querySelector<HTMLElement>("[data-pdf-annotation-layer]")

	if (layer === null) throw new Error("no layer")

	Reflect.set(layer, "setPointerCapture", () => undefined)

	return layer
}

function click(layer: HTMLElement, x: number, y: number): void {
	fireEvent.pointerDown(layer, { clientX: x, clientY: y, button: 0 })
	fireEvent.pointerUp(layer, { clientX: x, clientY: y, button: 0 })
}

describe("vertex shapes on the page", () => {
	it.each([
		["Polygon", { kind: "Polygon" }],
		["Cloud", { kind: "Polygon", cloud: true }]
	])("draws a %s a click per corner and closes it on the first corner", async (variant, expected) => {
		const { commands, view, finish } = setup("shape", variant)
		const layer = await layerOf(view)

		click(layer, 100, 100)
		fireEvent.pointerMove(layer, { clientX: 180, clientY: 120 })
		expect(view.container.querySelector("polygon.fo-pdf-tool-draft")?.getAttribute("points")).toBe("100,100 180,120")
		click(layer, 200, 100)
		click(layer, 150, 200)
		click(layer, 100, 100)

		await waitFor(() => {
			expect(commands).toEqual([
				[
					"annotations.poly",
					{
						page: 0,
						author: expect.any(String) as string,
						...expected,
						vertices: [
							[100, 100],
							[200, 100],
							[150, 200]
						]
					}
				]
			])
		})
		expect(view.container.querySelector("polygon.fo-pdf-tool-draft")).toBeNull()
		await waitFor(() => {
			expect(finish).toHaveBeenCalledTimes(1)
		})
	})

	it("ends a polyline on a double click", async () => {
		const { commands, view } = setup("shape", "PolyLine")
		const layer = await layerOf(view)

		click(layer, 100, 100)
		click(layer, 200, 150)
		expect(view.container.querySelector("polyline.fo-pdf-tool-draft")).not.toBeNull()
		click(layer, 200, 150)

		await waitFor(() => {
			expect(commands).toEqual([
				[
					"annotations.poly",
					expect.objectContaining({
						kind: "PolyLine",
						vertices: [
							[100, 100],
							[200, 150]
						]
					})
				]
			])
		})
	})

	it("places a polygon from the keyboard", async () => {
		const { commands, store, view } = setup("shape", "Polygon")

		await layerOf(view)
		act(() => {
			expect(store.key(0, { key: "Enter" })).toBe(true)
		})
		act(() => {
			store.key(0, { key: "Enter" })
		})

		await waitFor(() => {
			expect(commands).toEqual([
				[
					"annotations.poly",
					expect.objectContaining({
						kind: "Polygon",
						vertices: [
							[300, 360],
							[360, 440],
							[240, 440]
						]
					})
				]
			])
		})
	})
})

describe("measurements on the page", () => {
	it("measures a dragged distance in the device's unit", async () => {
		const { commands, view } = setup("measure", "distance")
		const layer = await layerOf(view)

		fireEvent.pointerDown(layer, { clientX: 100, clientY: 100, button: 0 })
		fireEvent.pointerMove(layer, { clientX: 244, clientY: 100 })
		expect(view.container.querySelector("line.fo-pdf-tool-draft")).not.toBeNull()
		fireEvent.pointerUp(layer, { clientX: 244, clientY: 100 })

		await waitFor(() => {
			expect(commands).toEqual([
				[
					"annotations.measure",
					expect.objectContaining({
						kind: "distance",
						unit: deviceMeasureUnit(),
						points: [
							[100, 100],
							[244, 100]
						]
					})
				]
			])
		})
	})

	it("measures nothing on a click without a drag", async () => {
		const { commands, view } = setup("measure", "distance")
		const layer = await layerOf(view)

		click(layer, 100, 100)
		await act(flush)
		expect(commands).toEqual([])

		fireEvent.pointerDown(layer, { clientX: 100, clientY: 100, button: 0 })
		fireEvent.pointerMove(layer, { clientX: 100, clientY: 244 })
		fireEvent.pointerUp(layer, { clientX: 100, clientY: 244 })

		await waitFor(() => {
			expect(commands).toEqual([
				[
					"annotations.measure",
					expect.objectContaining({
						kind: "distance",
						points: [
							[100, 100],
							[100, 244]
						]
					})
				]
			])
		})
	})

	it("measures an area a click per corner, ended with Enter", async () => {
		const { commands, store, view } = setup("measure", "area")
		const layer = await layerOf(view)

		click(layer, 100, 100)
		click(layer, 172, 100)
		click(layer, 172, 172)
		act(() => {
			expect(store.key(0, { key: "Enter" })).toBe(true)
		})

		await waitFor(() => {
			expect(commands).toEqual([["annotations.measure", expect.objectContaining({ kind: "area", page: 0 })]])
		})
	})
})

describe("callouts on the page", () => {
	it("anchors at the press, puts the box where the drag ends and draws the leader while typing", async () => {
		const { commands, view } = setup("textBox", "callout")
		const layer = await layerOf(view)

		fireEvent.pointerDown(layer, { clientX: 100, clientY: 300, button: 0 })
		fireEvent.pointerMove(layer, { clientX: 300, clientY: 200 })
		fireEvent.pointerUp(layer, { clientX: 300, clientY: 200 })

		const editor = view.container.querySelector<HTMLTextAreaElement>("textarea")
		const leader = view.container.querySelector("line.fo-pdf-tool-draft")

		expect(editor).not.toBeNull()
		expect([leader?.getAttribute("x1"), leader?.getAttribute("y1"), leader?.getAttribute("x2"), leader?.getAttribute("y2")]).toEqual([
			"100",
			"300",
			"300",
			"200"
		])

		if (editor === null) return

		fireEvent.change(editor, { target: { value: "Look here" } })
		fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true })

		await waitFor(() => {
			expect(commands).toEqual([
				[
					"annotations.callout",
					expect.objectContaining({ text: "Look here", anchor: [100, 300], rect: [300, 180, 500, 220], font: "Helv" })
				]
			])
		})
	})
})

describe("a placed callout's anchor", () => {
	it("is a handle of the selected callout: dragging it shows the leader and points it at the drop", async () => {
		const { commands, store, view } = setup("select", null)

		await layerOf(view)
		act(() => {
			store.select({
				page: 0,
				id: 7,
				type: "FreeText",
				rect: [300, 300, 500, 340],
				color: [0, 0, 0],
				interiorColor: null,
				opacity: 1,
				width: 1,
				author: "",
				created: null,
				modified: null,
				text: "Look",
				replyTo: null,
				geometry: "rect",
				locked: false,
				anchor: [150, 400]
			})
		})

		const handle = view.container.querySelector<HTMLElement>('[data-handle="anchor"]')

		if (handle === null) throw new Error("no anchor handle")

		Reflect.set(handle, "setPointerCapture", () => undefined)
		expect([handle.style.left, handle.style.top]).toEqual(["25%", "50%"])

		fireEvent.pointerDown(handle, { clientX: 150, clientY: 400, button: 0 })
		fireEvent.pointerMove(handle, { clientX: 200, clientY: 500 })

		const leader = view.container.querySelector("line.fo-pdf-tool-draft")

		expect([leader?.getAttribute("x1"), leader?.getAttribute("y1"), leader?.getAttribute("x2"), leader?.getAttribute("y2")]).toEqual([
			"200",
			"500",
			"300",
			"320"
		])

		fireEvent.pointerUp(handle, { clientX: 200, clientY: 500, button: 0 })

		await waitFor(() => {
			expect(commands).toEqual([["annotations.anchor", { page: 0, id: 7, anchor: [200, 500] }]])
		})
		expect(view.container.querySelector("line.fo-pdf-tool-draft")).toBeNull()
	})
})

describe("the tools offering them", () => {
	it("offers polygon, polyline and cloud shapes, a callout text box and a measure tool", () => {
		expect(SHAPE_VARIANTS.map(entry => entry.id)).toEqual(["Square", "Circle", "Line", "Arrow", "Polygon", "PolyLine", "Cloud"])
		expect(TEXT_BOX_VARIANTS.map(entry => entry.id)).toEqual(["textBox", "callout"])
		expect(polyShapeOf("Cloud")).toEqual({ kind: "Polygon", closed: true, cloud: true })
		expect(polyShapeOf("Square")).toBeNull()
		expect(measureKindOf("perimeter")).toBe("perimeter")
		expect(measureKindOf(null)).toBe("distance")
		expect(placementToolKey("measure", "area")).toBe("previewPdfAnnotToolArea")
		expect(placementToolKey("textBox", "callout")).toBe("previewPdfAnnotToolCallout")
		expect(placementToolKey("shape", "Cloud")).toBe("previewPdfAnnotToolCloud")
		expect(
			annotationLabel({
				type: "Polygon",
				author: "",
				text: measureLabel(
					"area",
					[
						[0, 0],
						[72, 0],
						[72, 72]
					],
					"in"
				)
			})
		).toMatchObject({ kind: "previewPdfAnnotToolPolygon", text: "0.50 sq in" })

		const tools = new Map(PDF_TOOLS.map(tool => [tool.id, tool]))

		expect(tools.get("annotations.measure")?.commands).toEqual(["annotations.measure"])
		expect(tools.get("annotations.shape")?.commands).toContain("annotations.poly")
		expect(tools.get("annotations.textBox")?.commands).toContain("annotations.callout")
	})
})
