// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import i18n from "i18next"
import { cellTextCode, slideRef, type DeckOp, type Xfrm } from "@filen/office/core/presentation"
import type { CommandResult, OpenInfo, SlideLayer, SlideRender } from "@filen/office/dom/presentation"
import { createShapeSelection, createTextEditing } from "@filen/office/react/presentation"
import { RibbonDialogsHost } from "@/features/presentation/components/ribbon/ribbonDialogs"
import { tableGroups } from "@/features/presentation/components/ribbon/table"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { previewPptxObjects } from "@/locales/en/previewPptx/objects"
import "@/lib/i18n"

// The Table tab's Draw Borders and Alignment groups: a Borders preset drawn with the pen over the selected cells (the
// whole table here), the pen's weight kept for the next preset, the vertical alignment shown pressed when every cell
// shares it, text direction and the cell margins presets and dialog.

i18n.addResourceBundle("en", "preview", previewPptxObjects, true, false)

const EMU = 9525
const ref = slideRef(256)
const FRAME: Xfrm = { x: 0, y: 0, cx: 200 * EMU, cy: 100 * EMU, rot: 0, flipH: false, flipV: false }
const INFO = {
	format: "pptx",
	slides: [{ ref, hidden: false }],
	size: { cx: 960 * EMU, cy: 540 * EMU },
	editable: true
} as unknown as OpenInfo

// A 1 × 2 table of 100 × 100 px cells, both bottom-anchored with PowerPoint's normal margins.
function renderOf(): SlideRender {
	const normal = [91440 / EMU, 45720 / EMU, 91440 / EMU, 45720 / EMU]
	const layer = {
		shape: { slide: ref, id: 4 },
		role: "table",
		drawing: {},
		matrix: [1, 0, 0, 1, 0, 0],
		box: { id: 4, xfrm: FRAME },
		table: {
			columnEdges: [0, 100, 200],
			rowEdges: [0, 100],
			areas: Int32Array.from([0, 0, 1, 1, 0, 1, 1, 1]),
			textBoxes: new Float64Array(8),
			margins: Float64Array.from([...normal, ...normal]),
			cellText: Uint8Array.from([cellTextCode("b", undefined), cellTextCode("b", "vert")]),
			flags: {}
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

function mount() {
	const selection = createShapeSelection()
	const ops: DeckOp[] = []

	selection.show(ref)
	selection.set([4])

	const editor: PresentationRibbonEditor = {
		info: INFO,
		render: renderOf(),
		selection,
		text: createTextEditing(),
		session: {} as never,
		command: (op: DeckOp): Promise<CommandResult> => {
			ops.push(op)

			return Promise.resolve({ ok: true, revision: 2, dirty: true })
		}
	}
	const groups = tableGroups({ editor, editable: true, t: i18n.getFixedT("en", "preview") } as never)

	render(
		<>
			<div
				data-testid="slide"
				tabIndex={0}
			/>
			<div data-testid="rowsColumns">{groups.find(group => group.id === "rowsColumns")?.content}</div>
			<div data-testid="styles">{groups.find(group => group.id === "styles")?.content}</div>
			<div data-testid="borders">{groups.find(group => group.id === "drawBorders")?.content}</div>
			<div data-testid="alignment">{groups.find(group => group.id === "alignment")?.content}</div>
			<RibbonDialogsHost editor={editor} />
		</>
	)

	return { ops }
}

const WHOLE = { row: 0, col: 0, rows: 1, cols: 2 }

async function choose(group: string, trigger: string, item: string, role = "menuitem"): Promise<void> {
	fireEvent.click(within(screen.getByTestId(group)).getByRole("button", { name: trigger }))

	const entry = await screen.findByRole(role, { name: item })

	await act(async () => {
		fireEvent.click(entry)
		await Promise.resolve()
	})
}

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("presentation table borders and alignment", () => {
	it("draws a Borders preset with the pen, its weight chosen first", async () => {
		const { ops } = mount()

		await choose("borders", "Pen weight", "3 pt", "menuitemradio")
		await choose("borders", "Borders", "Outside borders")

		const line = { w: 3 * 12_700, fill: { kind: "solid", color: { kind: "srgb", rgb: "000000" } } }

		// One undo step: a batch of one op per cell.
		expect(ops).toEqual([
			{
				family: "batch",
				kind: "batch",
				ops: [
					{
						family: "table",
						kind: "setCellProps",
						target: { slide: ref, id: 4 },
						range: { row: 0, col: 0, rows: 1, cols: 1 },
						props: { borders: { t: line, b: line, l: line } }
					},
					{
						family: "table",
						kind: "setCellProps",
						target: { slide: ref, id: 4 },
						range: { row: 0, col: 1, rows: 1, cols: 1 },
						props: { borders: { t: line, b: line, r: line } }
					}
				]
			}
		])
	})

	it("shows the shared anchor pressed and sets the anchor and direction of the cells", async () => {
		const { ops } = mount()
		const alignment = within(screen.getByTestId("alignment"))

		expect(alignment.getByRole("button", { name: "Align bottom" }).getAttribute("aria-pressed")).toBe("true")
		expect(alignment.getByRole("button", { name: "Align top" }).getAttribute("aria-pressed")).toBe("false")

		await act(async () => {
			fireEvent.click(alignment.getByRole("button", { name: "Center vertically" }))
			await Promise.resolve()
		})
		await choose("alignment", "Text direction", "Rotate all text 270°", "menuitemradio")

		expect(ops).toEqual([
			{ family: "table", kind: "setCellProps", target: { slide: ref, id: 4 }, range: WHOLE, props: { anchor: "ctr" } },
			{ family: "table", kind: "setCellProps", target: { slide: ref, id: 4 }, range: WHOLE, props: { vert: "vert270" } }
		])
	})

	it("sets a margins preset and marks the one the cells have", async () => {
		const { ops } = mount()

		fireEvent.click(within(screen.getByTestId("alignment")).getByRole("button", { name: "Cell margins" }))

		const normal = await screen.findByRole("menuitemcheckbox", { name: "Normal" })

		expect(normal.getAttribute("aria-checked")).toBe("true")

		await act(async () => {
			fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Wide" }))
			await Promise.resolve()
		})

		expect(ops.at(-1)).toEqual({
			family: "table",
			kind: "setCellProps",
			target: { slide: ref, id: 4 },
			range: WHOLE,
			props: { marL: 137160, marR: 137160, marT: 137160, marB: 137160 }
		})
	})

	it("applies custom margins, only the sides typed", async () => {
		const { ops } = mount()

		await choose("alignment", "Cell margins", "Custom margins…")

		const dialog = await screen.findByRole("dialog", { name: "Cell margins" })
		const left = within(dialog).getByRole("textbox", { name: /^Left/u })

		// Prefilled from the cells: 0.1 in, or 0.25 cm.
		expect(["0.1", "0.25"]).toContain((left as HTMLInputElement).value)

		fireEvent.change(left, { target: { value: "0" } })

		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }))
			await Promise.resolve()
		})

		// Only the side typed changes.
		expect(ops.at(-1)).toEqual({
			family: "table",
			kind: "setCellProps",
			target: { slide: ref, id: 4 },
			range: WHOLE,
			props: { marL: 0 }
		})
	})

	it("takes the largest margin the dialog names, in inches too", async () => {
		vi.spyOn(navigator, "language", "get").mockReturnValue("en-US")

		const { ops } = mount()

		await choose("alignment", "Cell margins", "Custom margins…")

		const dialog = within(await screen.findByRole("dialog", { name: "Cell margins" }))
		const left = dialog.getByRole("textbox", { name: "Left (in)" })
		const apply = dialog.getByRole<HTMLButtonElement>("button", { name: "Apply" })

		fireEvent.change(left, { target: { value: "3.95" } })
		expect(dialog.getByText("Enter a number from 0 to 3.94.")).toBeDefined()
		expect(apply.disabled).toBe(true)

		fireEvent.change(left, { target: { value: "3.94" } })
		expect(left.getAttribute("aria-invalid")).toBe("false")
		expect(apply.disabled).toBe(false)

		await act(async () => {
			fireEvent.click(apply)
			await Promise.resolve()
		})

		expect(ops.at(-1)).toMatchObject({ kind: "setCellProps", props: { marL: 3_600_000 } })
	})

	it.each([
		["borders", "Borders", "Outside borders", "menuitem"],
		["borders", "Pen weight", "3 pt", "menuitemradio"],
		["alignment", "Text direction", "Rotate all text 270°", "menuitemradio"],
		["alignment", "Cell margins", "Wide", "menuitemcheckbox"],
		["styles", "Table styles", "No style", "menuitem"],
		["styles", "Style options", "Header row", "menuitemcheckbox"],
		["rowsColumns", "Delete", "Delete rows", "menuitem"]
	])("gives the slide the focus back after a command (%s: %s)", async (group, trigger, item, role) => {
		mount()

		const slide = screen.getByTestId("slide")

		slide.focus()
		await choose(group, trigger, item, role)

		// A checkbox item leaves its menu open.
		if (screen.queryByRole("menu") !== null) fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })

		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
			expect(document.activeElement).toBe(slide)
		})
	})
})
