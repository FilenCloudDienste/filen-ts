// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import i18n from "i18next"
import { slideRef, type DeckOp } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, PresentationSessionApi, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection } from "@filen/office/react/presentation"
import { toast } from "sonner"
import { shapeFormatGroups } from "@/features/presentation/components/ribbon/shapeFormat"
import { PresentationShapePoints, shapePoints } from "@/features/presentation/components/ribbon/shapePoints"
import type { PresentationRibbonContext, PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// Shape Format ▸ Edit Shape: Change Shape replaces the selected shapes' outline with a preset's (lines keep theirs);
// Edit Points starts on the one selected shape, and says so when its outline can't be edited.

vi.mock("sonner", () => ({ toast: vi.fn() }))

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const ref = slideRef(256)
const BOX = { x: 0, y: 0, cx: 1000, cy: 1000, rot: 0, flipH: false, flipV: false }

interface TestShape {
	readonly id: number
	readonly line?: true
	readonly locks?: { readonly noMove?: true; readonly noResize?: true }
}

function renderOf(shapes: readonly TestShape[]): SlideRender {
	const layers = shapes.map(
		shape =>
			({
				shape: { slide: ref, id: shape.id },
				role: "shape",
				drawing: {},
				matrix: [1, 0, 0, 1, 0, 0],
				box: {
					id: shape.id,
					xfrm: BOX,
					...(shape.line === true ? { line: true } : {}),
					...(shape.locks === undefined ? {} : { locks: shape.locks })
				}
			}) as unknown as SlideLayer
	)

	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

function mount(shapes: readonly TestShape[], format: "pptx" | "odp" = "pptx"): DeckOp[] {
	const selection = createShapeSelection()
	const ops: DeckOp[] = []

	selection.show(ref)
	selection.set(shapes.map(shape => shape.id))

	const context: PresentationRibbonContext = {
		editable: true,
		phone: false,
		selection: new Set(["shape"]),
		t: i18n.t.bind(i18n),
		editor: {
			info: { format, slides: [{ ref, hidden: false }], editable: true } as unknown as OpenInfo,
			render: renderOf(shapes),
			selection,
			session: {} as PresentationSessionApi,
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
	shapePoints.reset()
	vi.mocked(toast).mockClear()
})

describe("Shape Format ▸ Edit Shape", () => {
	it("Change Shape sets the preset outline of every selected shape but a line, in one step", async () => {
		const ops = mount([{ id: 1 }, { id: 2 }, { id: 3, line: true }])

		fireEvent.click(screen.getByRole("button", { name: "Edit shape" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Change shape" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Oval" }))

		const geometry = { kind: "preset", preset: "ellipse", guides: [] }

		expect(ops).toEqual([
			{
				family: "batch",
				kind: "batch",
				ops: [
					{ family: "shape", kind: "setProps", target: { slide: ref, id: 1 }, props: { geometry } },
					{ family: "shape", kind: "setProps", target: { slide: ref, id: 2 }, props: { geometry } }
				]
			}
		])
	})

	it("Edit Points starts on the one selected shape, measured from its centre", async () => {
		mount([{ id: 4 }])

		fireEvent.click(screen.getByRole("button", { name: "Edit shape" }))
		await act(async () => {
			fireEvent.click(await screen.findByRole("menuitem", { name: "Edit points" }))
		})

		await vi.waitFor(() => {
			expect(shapePoints.getSnapshot()).toEqual({ slide: ref, id: 4, origin: { x: 500, y: 500 } })
		})
	})

	it("Edit Points is off for a line or several shapes", async () => {
		mount([{ id: 1 }, { id: 2 }])

		fireEvent.click(screen.getByRole("button", { name: "Edit shape" }))

		expect((await screen.findByRole("menuitem", { name: "Edit points" })).getAttribute("aria-disabled")).toBe("true")
	})

	it("Change Shape on an ODP deck sets the preset outline as typed geometry", async () => {
		const ops = mount([{ id: 1 }], "odp")

		fireEvent.click(screen.getByRole("button", { name: "Edit shape" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Change shape" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Oval" }))

		expect(ops).toEqual([
			{
				family: "shape",
				kind: "setProps",
				target: { slide: ref, id: 1 },
				props: { geometry: { kind: "preset", preset: "ellipse", guides: [] } }
			}
		])
	})

	it("Edit Points is off for a shape the file locks against moving or resizing", async () => {
		for (const locks of [{ noResize: true }, { noMove: true }] as const) {
			mount([{ id: 1, locks }])

			fireEvent.click(screen.getByRole("button", { name: "Edit shape" }))

			expect((await screen.findByRole("menuitem", { name: "Edit points" })).getAttribute("aria-disabled")).toBe("true")

			cleanup()
		}
	})
})

describe("Edit Points on an outline it can't edit", () => {
	function editPoints(answer: Promise<unknown>): void {
		const command = vi.fn()
		const editor = {
			info: { format: "pptx", slides: [{ ref, hidden: false }], editable: true, size: { cx: 10_000, cy: 10_000 } },
			render: renderOf([{ id: 4 }]),
			selection: createShapeSelection(),
			session: { shapeGeometry: () => answer },
			command
		} as unknown as PresentationRibbonEditor

		render(
			<PresentationShapePoints
				editor={editor}
				scale={1}
			/>
		)
		act(() => {
			shapePoints.edit(ref, { id: 4, xfrm: BOX })
		})
	}

	// A donut is two subpaths; the session answers null for an outline the deck's format keeps as written (an ODP
	// shape's own enhanced geometry, a picture, a group).
	for (const [name, answer] of [
		["several subpaths", { kind: "preset", preset: "donut", guides: [] }],
		["no outline the session can read", null]
	] as const)
		it(`ends and says so for ${name}`, async () => {
			editPoints(Promise.resolve(answer))

			await vi.waitFor(() => {
				expect(shapePoints.getSnapshot()).toEqual({})
			})
			expect(toast).toHaveBeenCalledWith("The points of this shape's outline can't be edited.")
		})

	it("starts without a word for a single-path outline", async () => {
		editPoints(Promise.resolve({ kind: "preset", preset: "rect", guides: [] }))

		await act(async () => {
			await Promise.resolve()
		})

		expect(shapePoints.getSnapshot().id).toBe(4)
		expect(toast).not.toHaveBeenCalled()
	})
})
