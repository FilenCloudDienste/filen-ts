// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import { SHAPE_GALLERY, slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { insertObjectsGroups } from "@/features/presentation/components/ribbon/insertObjects"
import { fromCentre, PresentationShapeDrawing } from "@/features/presentation/components/ribbon/shapeDrawing"
import { shapeDrawing } from "@/features/presentation/components/ribbon/shapeDrawingStore"
import { motionPaths } from "@/features/presentation/components/ribbon/motionPaths"
import "@/lib/i18n"

vi.mock("@/features/preview/lib/docxImages", () => ({
	BROWSER_PICTURE_CODECS: {},
	driveSource: () => undefined,
	fileSource: () => undefined
}))

// The Insert ▸ Shapes gallery: every group's thumbnails named for assistive technology, the connectors ODP cannot
// write left out of an ODP deck's, a thumbnail inserting its shape, and the drawing tools starting on the slide.

const EMU = 9525
const ref = slideRef(256)

function editorOf(format: "pptx" | "odp", sent: DeckOp[]): PresentationRibbonEditor {
	const selection = createShapeSelection()

	selection.show(ref)

	const slide = { ref, index: 0, revision: 1, layers: [] } as unknown as SlideRender

	return {
		info: { format, slides: [{ ref, hidden: false }], size: { cx: 960 * EMU, cy: 540 * EMU }, editable: true } as unknown as OpenInfo,
		render: undefined,
		selection,
		session: { render: vi.fn(() => Promise.resolve([slide])) } as unknown as PresentationSessionApi,
		command: (op: DeckOp): Promise<CommandResult> => {
			sent.push(op)

			return Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
	}
}

async function openGallery(editor: PresentationRibbonEditor): Promise<HTMLElement> {
	const shapes = insertObjectsGroups({ editable: true, phone: false, selection: new Set(), t: i18n.t.bind(i18n), editor }).find(
		group => group.id === "shapes"
	)

	render(<>{shapes?.content}</>)
	fireEvent.click(screen.getByRole("button", { name: "Shapes" }))

	return screen.findByRole("menu")
}

afterEach(() => {
	cleanup()
	shapeDrawing.reset()
	motionPaths.reset()
})

describe("the shapes gallery", () => {
	it("offers every group, each thumbnail inserting its shape", async () => {
		const sent: DeckOp[] = []
		const menu = await openGallery(editorOf("pptx", sent))
		const items = within(menu).getAllByRole("menuitem")

		expect(items).toHaveLength(Object.values(SHAPE_GALLERY).flat().length + 3)

		for (const name of ["Flowchart", "Callouts", "Stars and banners", "Equation shapes", "Action buttons"])
			expect(within(menu).getByText(name)).toBeDefined()

		fireEvent.click(within(menu).getByRole("menuitem", { name: "Flowchart: decision" }))

		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})
		expect(sent[0]).toMatchObject({
			family: "shape",
			kind: "insert",
			slide: ref,
			shape: { props: { geometry: { preset: "flowChartDecision" } } }
		})
	})

	it("offers an ODP deck the routed connectors it writes as draw:connector", async () => {
		const menu = await openGallery(editorOf("odp", []))

		expect(within(menu).getByRole("menuitem", { name: "Elbow arrow connector" })).toBeDefined()
		expect(within(menu).getByRole("menuitem", { name: "Line arrow" })).toBeDefined()
	})

	it("starts a drawing tool on the slide in view", async () => {
		const menu = await openGallery(editorOf("pptx", []))

		fireEvent.click(within(menu).getByRole("menuitem", { name: "Freeform: scribble" }))

		await waitFor(() => {
			expect(shapeDrawing.getSnapshot()).toEqual({ tool: "scribble", slide: ref })
		})
	})

	it("keeps one drawing tool on the slide at a time", () => {
		shapeDrawing.draw(ref, "scribble")
		motionPaths.draw(ref, "freeform", 3)

		expect(shapeDrawing.getSnapshot()).toEqual({})
		expect(motionPaths.getSnapshot()).toEqual({ tool: "freeform", shape: 3, slide: ref })

		shapeDrawing.draw(ref, "curve")

		expect(motionPaths.getSnapshot()).toEqual({})

		motionPaths.edit(ref, 7)

		expect(shapeDrawing.getSnapshot()).toEqual({})
		expect(motionPaths.getSnapshot()).toEqual({ editing: 7, slide: ref })
	})

	it("gives the slide's shapes the focus once a shape is drawn, and what had it before when the tool is left", async () => {
		const sent: DeckOp[] = []
		const editor = editorOf("pptx", sent)
		const drawingEditor = { ...editor, render: (await editor.session.render([ref]))[0] }

		render(
			<div
				data-testid="canvas"
				tabIndex={-1}
			>
				<div
					data-fo-shape-edit=""
					data-testid="shapes"
					tabIndex={0}
				/>
				<PresentationShapeDrawing
					editor={drawingEditor}
					scale={1}
				/>
			</div>
		)

		const canvas = screen.getByTestId("canvas")
		const layer = (): HTMLElement => screen.getByRole("application")

		canvas.focus()
		act(() => {
			shapeDrawing.draw(ref, "curve")
		})
		expect(document.activeElement).toBe(layer())
		fireEvent.keyDown(layer(), { key: "Escape" })
		expect(document.activeElement).toBe(canvas)

		act(() => {
			shapeDrawing.draw(ref, "curve")
		})
		fireEvent.keyDown(layer(), { key: " " })
		fireEvent.keyDown(layer(), { key: "ArrowRight", shiftKey: true })
		fireEvent.keyDown(layer(), { key: " " })
		fireEvent.keyDown(layer(), { key: "Enter" })

		expect(document.activeElement).toBe(screen.getByTestId("shapes"))
		await waitFor(() => {
			expect(sent).toHaveLength(1)
		})
	})

	it("places a path drawn from the slide's centre on the slide", () => {
		const path = fromCentre({
			xs: Float64Array.of(-0.5, 0.25),
			ys: Float64Array.of(0, 0.5),
			kinds: Uint8Array.of(0, 0),
			curves: Uint8Array.of(0),
			controls: Float64Array.of(-0.25, 0.1, 0, 0.3),
			closed: false
		})

		expect([...path.xs]).toEqual([0, 0.75])
		expect([...path.ys]).toEqual([0.5, 1])
		expect([...path.controls]).toEqual([0.25, 0.6, 0.5, 0.8])
	})
})
