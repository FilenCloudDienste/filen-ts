// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp, type Geometry, type ShapeRef } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { shapeFormatGroups } from "@/features/presentation/components/ribbon/shapeFormat"
import type { PresentationRibbonContext } from "@/features/presentation/components/ribbon/tabs"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

const toast = vi.hoisted(() => vi.fn())

vi.mock("sonner", () => ({ toast }))

// Shape Format ▸ Merge Shapes: the selected shapes' outlines read from the session and merged into the first selected
// shape as one step.

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const ref = slideRef(256)
const RECT: Geometry = { kind: "preset", preset: "rect", guides: [] }

function renderOf(boxes: readonly (readonly [number, number])[], role = "shape"): SlideRender {
	const layers = boxes.map(
		([id, x]) =>
			({
				shape: { slide: ref, id },
				role,
				drawing: {},
				matrix: [1, 0, 0, 1, 0, 0],
				box: { id, xfrm: { x, y: x, cx: 1_000_000, cy: 1_000_000, rot: 0, flipH: false, flipV: false } }
			}) as unknown as SlideLayer
	)

	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

function mount(selected: readonly number[], role = "shape", second = 500_000): DeckOp[] {
	const selection = createShapeSelection()
	const ops: DeckOp[] = []

	selection.show(ref)
	selection.set([...selected])

	const context: PresentationRibbonContext = {
		editable: true,
		phone: false,
		selection: new Set(["shape"]),
		t: i18n.t.bind(i18n),
		editor: {
			info: { format: "pptx", slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
			render: renderOf(
				[
					[1, 0],
					[2, second]
				],
				role
			),
			selection,
			session: {
				shapeGeometry: (_target: ShapeRef) => Promise.resolve(RECT),
				outline: () =>
					Promise.resolve({ slide: ref, revision: 1, shapes: [{ id: 1 }, { id: 2 }, { id: 9, children: [{ id: 12 }] }] })
			} as unknown as PresentationSessionApi,
			command: (op: DeckOp): Promise<CommandResult> => {
				ops.push(op)

				return Promise.resolve({ ok: true, revision: ops.length, dirty: true })
			}
		}
	}
	const group = shapeFormatGroups(context).find(entry => entry.id === "editShape")

	if (group === undefined) throw new Error("no editShape group")

	render(<>{group.content}</>)

	return ops
}

afterEach(() => {
	cleanup()
	toast.mockClear()
})

describe("Shape Format ▸ Merge shapes", () => {
	it("unites the selected shapes into the first selected, the others deleted, in one step", async () => {
		const ops = mount([2, 1])

		fireEvent.click(screen.getByRole("button", { name: "Merge shapes" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Union" }))

		await waitFor(() => {
			expect(ops.length).toBe(1)
		})

		const [op] = ops

		if (op?.family !== "batch") throw new Error("not a batch")

		expect(op.ops.map(inner => inner.kind)).toEqual(["setXfrm", "setProps", "delete"])
		expect(op.ops[0]).toMatchObject({ target: { slide: ref, id: 2 }, xfrm: { x: 0, y: 0, cx: 1_500_000, cy: 1_500_000 } })
		expect(op.ops[2]).toEqual({ family: "shape", kind: "delete", slide: ref, shapes: [1] })
	})

	it("gives Fragment's copies ids beyond every id of the slide, group members included", async () => {
		const ops = mount([1, 2])

		fireEvent.click(screen.getByRole("button", { name: "Merge shapes" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Fragment" }))

		await waitFor(() => {
			expect(ops.length).toBe(1)
		})

		const [op] = ops

		if (op?.family !== "batch") throw new Error("not a batch")

		expect(op.ops.filter(inner => inner.kind === "duplicate").map(inner => (inner as { ids?: readonly number[] }).ids)).toEqual([
			[13],
			[14]
		])
	})

	it("says an Intersect of shapes that do not overlap leaves nothing, and sends no step", async () => {
		const ops = mount([1, 2], "shape", 5_000_000)

		fireEvent.click(screen.getByRole("button", { name: "Merge shapes" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Intersect" }))

		await waitFor(() => {
			expect(toast).toHaveBeenCalledWith(previewPptxObjects.previewPptxShapeMergeEmpty)
		})
		expect(ops).toEqual([])
	})

	it("is offered only for two or more shapes with outlines of their own", () => {
		mount([1])

		expect(screen.getByRole("button", { name: "Merge shapes" }).hasAttribute("disabled")).toBe(true)

		cleanup()
		mount([1, 2], "picture")

		expect(screen.getByRole("button", { name: "Merge shapes" }).hasAttribute("disabled")).toBe(true)
	})
})
