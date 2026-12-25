// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useEffect } from "react"
import { toast } from "sonner"
import { gridView, type SheetGridHandle, type SheetGridModel, type SheetGridState, type SheetKeyBindings } from "@filen/office/react/sheet"
import { anchorBox, type SheetBox, type SheetDrawingObject } from "@filen/office/react/sheet/drawings"
import type { SheetLayout, SheetRefusal } from "@filen/office/core/sheet"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { requestImage } from "@/features/spreadsheet/objects/insertRequests"
import { requestShape } from "@/features/spreadsheet/objects/shapeRequests"
import { WORDART_ENTRIES, objectLabel, objectsEditable, pictureRefusalKey } from "@/features/spreadsheet/objects/objects.logic"
import { selectObject, selectedObjectKey } from "@/features/spreadsheet/objects/objectSelection"
import { requestFormControl } from "@/features/spreadsheet/objects/formControlRequests"
import { useSheetFormControls } from "@/features/spreadsheet/objects/useSheetFormControls"
import { openGrid, sessionOf, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"

// Pictures in the sheet view: drawn over the grid with their names, selected by a press, deleted by Delete (and the
// selection given back to the cells), a press on a cell deselecting them, and the toolbar's request for a picture from
// the drive opening the drive's picker.

vi.mock("@/features/drive/components/driveFilePickerDialog", () => ({
	DriveFilePickerDialog: ({ title }: { title: string }) => <div role="dialog">{title}</div>
}))

const { useSheetObjects } = await import("@/features/spreadsheet/objects/useSheetObjects")

// A 1×1 PNG.
const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
	character => character.charCodeAt(0)
)

beforeAll(() => {
	URL.createObjectURL = () => "blob:picture"
	URL.revokeObjectURL = () => undefined
	Element.prototype.setPointerCapture = () => undefined
})

afterEach(() => {
	cleanup()
})

// An object's element by its accessible name (placed off screen here: the test grid draws no frame).
async function findObject(name: string): Promise<HTMLElement> {
	return waitFor(() => {
		const found = document.querySelector<HTMLElement>(`[role="img"][aria-label="${name}"]`)

		if (found === null) throw new Error(`no object ${name}`)

		return found
	})
}

function pickFiles(files: readonly File[]): void {
	const input = document.querySelector<HTMLInputElement>("[data-sheet-picture-input]")

	if (input === null) throw new Error("no file chooser")

	fireEvent.change(input, { target: { files } })
}

// A grid handle; with `model`, an 800 by 600 px view of its sheet at the top left, drawn whenever the model repaints.
// Its frames: schedule draws one on the next animation frame, which calls the frame listeners.
function gridHandle(focus: () => void, model?: SheetGridModel): SheetGridHandle {
	const currentView = () => {
		const axes = model?.axes(0) ?? null
		const layout = model?.layout(0) ?? null

		return axes === null || layout === null ? null : gridView(axes, layout, { top: 0, left: 0 }, 800, 600)
	}
	const frames = new Set<() => void>()
	let frame = 0
	const schedule = () => {
		if (frame !== 0) return

		frame = requestAnimationFrame(() => {
			frame = 0

			for (const listener of frames) listener()
		})
	}

	return {
		renderer: { currentView, schedule, scrollBy: () => undefined },
		onFrame: (listener: () => void) => {
			const unpaint = model?.onPaint(listener)

			frames.add(listener)

			return () => {
				frames.delete(listener)
				unpaint?.()
			}
		},
		reveal: vi.fn(),
		focus
	} as unknown as SheetGridHandle
}

function Objects({
	grid,
	handle,
	canEdit,
	bindings,
	onExtension
}: {
	grid: SheetGridState
	handle: SheetGridHandle
	canEdit: boolean
	bindings: SheetKeyBindings | undefined
	onExtension: (extension: SheetBodyExtension) => void
}) {
	const options = {
		grid,
		gridRef: { current: handle },
		handle: { session: grid.model.session } as unknown as SheetHandle,
		canEdit,
		text: false,
		ods: false,
		bindings
	}
	const extension = useSheetObjects(options)
	const controls = useSheetFormControls(options)

	useEffect(() => {
		onExtension(extension)
	})

	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger
					render={
						<div
							data-testid="grid"
							className="fo-sheet"
						>
							{extension.overlay}
							{controls.overlay}
						</div>
					}
				/>
				<ContextMenuContent>
					{extension.menuItems}
					{controls.menuItems}
				</ContextMenuContent>
			</ContextMenu>
			<button type="button">After the grid</button>
			{extension.dialogs}
			{controls.dialogs}
		</>
	)
}

async function mount(
	options: {
		viewed?: boolean
		// `width` and `height` in px (the picture's own 1 px without them).
		pictures?: readonly { readonly row: number; readonly alt: string; readonly width?: number; readonly height?: number }[]
		canEdit?: boolean
		bindings?: SheetKeyBindings
		// The sheet's layout as the view sees it (a right-to-left sheet, a locked object).
		layout?: (layout: SheetLayout) => SheetLayout
	} = {}
): Promise<{ model: SheetGridModel; extension: () => SheetBodyExtension; focus: ReturnType<typeof vi.fn> }> {
	const model = await openGrid(
		await workbook([
			{ name: "One", rows: [["a"]] },
			{ name: "Two", rows: [["b"]] }
		]),
		"xlsx"
	)

	for (const picture of options.pictures ?? [{ row: 1, alt: "Company logo" }]) {
		const inserted = await model.command({
			type: "drawing.insertImage",
			sheet: 0,
			placement: {
				from: { row: picture.row, col: 1, rowOff: 0, colOff: 0 },
				...(picture.width !== undefined && { cx: picture.width * 9525 }),
				...(picture.height !== undefined && { cy: picture.height * 9525 })
			},
			bytes: PNG,
			name: "",
			alt: picture.alt
		})

		expect(inserted.ok).toBe(true)
	}

	const seen = options.layout

	if (seen !== undefined) {
		const snapshot = model.getSnapshot.bind(model)
		const layout = model.layout.bind(model)
		const looks = new WeakMap<SheetLayout, SheetLayout>()
		const seenAs = (real: SheetLayout | null): SheetLayout | null => {
			if (real === null) return null

			const known = looks.get(real) ?? seen(real)

			looks.set(real, known)

			return known
		}
		let last: { real: ReturnType<typeof snapshot>; seen: ReturnType<typeof snapshot> } | null = null

		vi.spyOn(model, "layout").mockImplementation(sheet => seenAs(layout(sheet)))
		vi.spyOn(model, "getSnapshot").mockImplementation(() => {
			const real = snapshot()

			if (last?.real !== real) last = { real, seen: { ...real, layout: seenAs(real.layout) } }

			return last.seen
		})
	}

	const focus = vi.fn()
	const handle = gridHandle(focus, options.viewed === true ? model : undefined)
	let latest: SheetBodyExtension | null = null

	render(
		<GridHarness model={model}>
			{grid => (
				<Objects
					grid={grid}
					handle={handle}
					canEdit={options.canEdit ?? true}
					bindings={options.bindings}
					onExtension={extension => {
						latest = extension
					}}
				/>
			)}
		</GridHarness>
	)

	return {
		model,
		focus,
		extension: () => {
			if (latest === null) throw new Error("not rendered")

			return latest
		}
	}
}

const SIZED = [{ row: 1, alt: "Company logo", width: 100, height: 50 }]

// The picture's box on the sheet (px at 100 %).
function startBox(model: SheetGridModel): SheetBox {
	const axes = model.axes(0)
	const object = model.layout(0)?.extensions?.drawings?.objects[0]

	if (axes === null || object === undefined) throw new Error("no picture")

	return anchorBox(object.anchor, axes)
}

// The boxes the moves sent for `keys` pressed on the selected picture, each refused so that each starts from where it is.
async function keyedBoxes(
	model: SheetGridModel,
	keys: readonly { key: string; shiftKey?: boolean; altKey?: boolean }[]
): Promise<SheetBox[]> {
	const picture = await findObject("Company logo")
	const axes = model.axes(0)
	const command = vi.spyOn(model, "command").mockResolvedValue({
		ok: false,
		refusal: { reason: "protectedSheet", detail: "objects" },
		state: model.getSnapshot().state
	})

	if (axes === null) throw new Error("no axes")

	act(() => {
		selectObject(model, { sheet: 0, key: 0 })
	})

	for (const key of keys) fireEvent.keyDown(picture, key)

	await act(async () => {
		await Promise.resolve()
	})

	const boxes = command.mock.calls.flatMap(([sent]) => (sent.type === "drawing.move" ? [anchorBox(sent.anchor, axes)] : []))

	command.mockRestore()

	return boxes
}

describe("sheet objects view", () => {
	it("draws an inserted picture as an image named by its alt text, selects it on a press and deletes it with Delete", async () => {
		const { model, focus } = await mount()
		const picture = await findObject("Company logo")

		fireEvent.pointerDown(picture, { button: 0, pointerId: 1, pointerType: "mouse" })
		expect(selectedObjectKey(model)).toEqual({ sheet: 0, key: 0 })

		fireEvent.keyDown(picture, { key: "Delete" })

		await waitFor(() => {
			expect(document.querySelector('[role="img"][aria-label="Company logo"]')).toBeNull()
		})
		expect(selectedObjectKey(model)).toBeNull()
		expect(focus).toHaveBeenCalled()
		expect(model.getSnapshot().layout?.extensions?.drawings).toBeUndefined()
	})

	it("gives the selection back to the cells on a press on a cell", async () => {
		const { model, extension } = await mount()

		await findObject("Company logo")
		act(() => {
			selectObject(model, { sheet: 0, key: 0 })
		})
		act(() => {
			extension().grid?.pointer?.({
				kind: "down",
				row: 0,
				col: 0,
				clientX: 0,
				clientY: 0,
				pointerType: "mouse",
				ctrlKey: false,
				metaKey: false,
				shiftKey: false,
				altKey: false,
				editing: false
			})
		})
		expect(selectedObjectKey(model)).toBeNull()
	})

	it("selects an object on a tap on a touch screen, where objects let the finger through to the grid", async () => {
		const { model, extension } = await mount()
		const picture = await findObject("Company logo")
		const pane = picture.parentElement

		if (pane === null) throw new Error("no pane")

		pane.style.visibility = "visible"

		const rect = { left: 100, top: 100, right: 200, bottom: 150, x: 100, y: 100, width: 100, height: 50, toJSON: () => ({}) }

		picture.getBoundingClientRect = () => rect
		pane.getBoundingClientRect = () => ({ ...rect, left: 0, top: 0, right: 1000, bottom: 700 })

		const tap = (clientX: number, clientY: number): unknown =>
			extension().grid?.pointer?.({
				kind: "down",
				row: 3,
				col: 2,
				clientX,
				clientY,
				pointerType: "touch",
				ctrlKey: false,
				metaKey: false,
				shiftKey: false,
				altKey: false,
				editing: false
			})

		let taken: unknown

		act(() => {
			taken = tap(150, 120)
		})
		expect(taken).toBe(true)
		expect(selectedObjectKey(model)).toEqual({ sheet: 0, key: 0 })
		act(() => {
			taken = tap(400, 400)
		})
		expect(taken).toBeUndefined()
		expect(selectedObjectKey(model)).toBeNull()
	})

	it("runs what the grid menu's items say when they are clicked", async () => {
		const { model } = await mount()
		const picture = await findObject("Company logo")
		const menu = async (name: string): Promise<void> => {
			fireEvent.contextMenu(screen.getByTestId("grid"))
			fireEvent.click(await screen.findByRole("menuitem", { name }))
		}

		fireEvent.pointerDown(picture, { button: 0, pointerId: 1, pointerType: "mouse" })
		await menu("Edit alt text…")
		expect((await screen.findByRole("dialog")).textContent).toContain("Alt text")
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Description" }), { key: "Escape" })

		const chooser = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined)

		fireEvent.contextMenu(screen.getByTestId("grid"))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Insert image" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Image from file…" }))
		expect(chooser).toHaveBeenCalled()
		chooser.mockRestore()

		await menu("Delete object")
		await waitFor(() => {
			expect(model.getSnapshot().layout?.extensions?.drawings).toBeUndefined()
		})
	})

	it("puts an object a refused move left back where it is", async () => {
		const { model } = await mount({ viewed: true })
		const picture = await findObject("Company logo")
		const before = picture.style.transform
		const refused = vi.spyOn(model, "command").mockResolvedValueOnce({
			ok: false,
			refusal: { reason: "protectedSheet", detail: "objects" },
			state: model.getSnapshot().state
		})

		fireEvent.pointerDown(picture, { button: 0, pointerId: 1, pointerType: "mouse", clientX: 10, clientY: 10 })
		fireEvent.pointerMove(picture, { pointerId: 1, clientX: 110, clientY: 60 })
		await waitFor(() => {
			expect(picture.style.transform).not.toBe(before)
		})
		fireEvent.pointerUp(picture, { pointerId: 1, clientX: 110, clientY: 60 })

		await waitFor(() => {
			expect(refused).toHaveBeenCalledWith(expect.objectContaining({ type: "drawing.move" }))
			expect(picture.style.transform).toBe(before)
		})
	})

	it("draws only the objects on screen or near it", async () => {
		await mount({
			viewed: true,
			pictures: [
				{ row: 1, alt: "Near" },
				{ row: 4000, alt: "Far" }
			]
		})

		const near = await findObject("Near")
		const far = await findObject("Far")

		await waitFor(() => {
			expect(near.childElementCount).toBeGreaterThan(0)
		})
		expect(far.childElementCount).toBe(0)
	})

	it("selects the first object on screen with Ctrl+Alt+5, and the sheet's first, scrolled to, when none is", async () => {
		const { model, extension } = await mount({
			viewed: true,
			pictures: [
				{ row: 4000, alt: "Far" },
				{ row: 1, alt: "Near" }
			]
		})
		const near = await findObject("Near")

		act(() => {
			expect(extension().shortcut?.("selectObject")).toBe(true)
		})
		expect(selectedObjectKey(model)).toEqual({ sheet: 0, key: 1 })
		await waitFor(() => {
			expect(document.activeElement).toBe(near)
		})
		expect(extension().shortcut?.("find")).toBe(false)
	})

	it("takes focus when an object is selected, never back from what follows the grid when the sheet changes", async () => {
		const { model } = await mount()
		const picture = await findObject("Company logo")
		const after = screen.getByRole("button", { name: "After the grid" })

		act(() => {
			selectObject(model, { sheet: 0, key: 0 })
		})
		await waitFor(() => {
			expect(document.activeElement).toBe(picture)
		})

		after.focus()

		const object = model.getSnapshot().layout?.extensions?.drawings?.objects[0]

		if (object === undefined) throw new Error("no object")

		const changed = await act(() => model.command({ type: "drawing.alt", sheet: 0, key: object.key, stamp: object.stamp, alt: "Logo" }))

		expect(changed.ok).toBe(true)
		await findObject("Logo")
		expect(document.activeElement).toBe(after)
	})

	it("opens a picture's alternative text with Enter or F2, and its menu with Shift+F10", async () => {
		const { model } = await mount()
		const picture = await findObject("Company logo")

		act(() => {
			selectObject(model, { sheet: 0, key: 0 })
		})
		fireEvent.keyDown(picture, { key: "Enter" })
		expect((await screen.findByRole("dialog")).textContent).toContain("Alt text")
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Description" }), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		fireEvent.keyDown(picture, { key: "F2" })
		expect((await screen.findByRole("dialog")).textContent).toContain("Alt text")
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Description" }), { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})

		fireEvent.keyDown(picture, { key: "F10", shiftKey: true })
		expect(await screen.findByRole("menuitem", { name: "Edit alt text…" })).toBeDefined()
	})

	it("keeps the line breaks of a picture's alternative text", async () => {
		const { model } = await mount()
		const picture = await findObject("Company logo")
		const alt = "Company logo\n\nDescription automatically generated"

		act(() => {
			selectObject(model, { sheet: 0, key: 0 })
		})
		fireEvent.keyDown(picture, { key: "Enter" })
		await screen.findByRole("dialog")
		fireEvent.change(screen.getByRole("textbox", { name: "Description" }), { target: { value: alt } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		await waitFor(() => {
			expect(model.getSnapshot().layout?.extensions?.drawings?.objects[0]?.alt).toBe(alt)
		})
		expect(screen.queryByRole("dialog")).toBeNull()
	})

	it("moves on from the last object with Tab, and back to the cells with Shift+Tab", async () => {
		const { model, focus } = await mount()
		const picture = await findObject("Company logo")
		const after = screen.getByRole("button", { name: "After the grid" })

		after.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList
		act(() => {
			selectObject(model, { sheet: 0, key: 0 })
		})
		await waitFor(() => {
			expect(document.activeElement).toBe(picture)
		})
		expect(picture.tabIndex).toBe(0)

		fireEvent.keyDown(picture, { key: "Tab" })
		expect(document.activeElement).toBe(after)
		// Still selected: what follows (the chart editor) acts on it.
		expect(selectedObjectKey(model)).toEqual({ sheet: 0, key: 0 })

		picture.focus()
		fireEvent.keyDown(picture, { key: "Tab", shiftKey: true })
		expect(selectedObjectKey(model)).toBeNull()
		expect(focus).toHaveBeenCalled()
	})

	it("resizes a selected object from its trailing or bottom edge with Shift and the arrows, by 1 px with Alt", async () => {
		const { model } = await mount({ pictures: SIZED })
		const sent = await keyedBoxes(model, [
			{ key: "ArrowRight", shiftKey: true },
			{ key: "ArrowDown", shiftKey: true },
			{ key: "ArrowRight", shiftKey: true, altKey: true },
			{ key: "ArrowLeft", shiftKey: true },
			{ key: "ArrowRight" }
		])
		const start = startBox(model)

		expect(sent).toEqual([
			{ ...start, width: start.width + 10 },
			{ ...start, height: start.height + 10 },
			{ ...start, width: start.width + 1 },
			{ ...start, width: start.width - 10 },
			{ ...start, x: start.x + 10 }
		])
	})

	it("mirrors Shift and the arrows on a right-to-left sheet", async () => {
		const { model } = await mount({ pictures: SIZED, layout: layout => ({ ...layout, rightToLeft: true }) })
		const start = startBox(model)

		expect(
			await keyedBoxes(model, [
				{ key: "ArrowLeft", shiftKey: true },
				{ key: "ArrowRight", shiftKey: true }
			])
		).toEqual([
			{ ...start, width: start.width + 10 },
			{ ...start, width: start.width - 10 }
		])
	})

	it("resizes nothing from the keyboard on a read-only grid or for an object the file locks against resizing", async () => {
		const locked = await mount({
			pictures: SIZED,
			layout: layout => {
				const drawings = layout.extensions?.drawings

				return drawings === undefined
					? layout
					: {
							...layout,
							extensions: {
								...layout.extensions,
								drawings: { ...drawings, objects: drawings.objects.map(object => ({ ...object, noResize: true })) }
							}
						}
			}
		})

		expect(await keyedBoxes(locked.model, [{ key: "ArrowRight", shiftKey: true }])).toEqual([])
		// Still moved by the arrows alone.
		expect(await keyedBoxes(locked.model, [{ key: "ArrowRight" }])).toHaveLength(1)
		cleanup()

		const readOnly = await mount({ pictures: SIZED, canEdit: false })

		expect(await keyedBoxes(readOnly.model, [{ key: "ArrowRight", shiftKey: true }])).toEqual([])
	})

	it("opens the drive's picker when the toolbar asks for a picture from the drive", async () => {
		const { model } = await mount()

		act(() => {
			requestImage(model, "drive")
		})
		expect((await screen.findByRole("dialog")).textContent).toBe("Insert an image from your drive")
	})

	it("inserts WordArt holding placeholder text when the toolbar asks for it, and opens its text", async () => {
		const { model } = await mount()

		act(() => {
			requestShape(model, "wordArt:accent1")
		})

		const field = await screen.findByRole("textbox")

		expect((field as HTMLTextAreaElement).value).toBe("Your text here")
		expect(model.layout(0)?.extensions?.drawings?.objects.at(-1)?.name).toMatch(/^Rectangle \d+$/)
	})

	for (const { title, pictures } of [
		{ title: "the sheet's only object", pictures: [] },
		{ title: "one object of several", pictures: [{ row: 1, alt: "Company logo" }] }
	]) {
		it(`gives the keys and the selection back to the cells when the insert of ${title} is undone from it`, async () => {
			const { model, focus } = await mount({ pictures })
			const key = pictures.length

			act(() => {
				requestShape(model, "rect")
			})
			await waitFor(() => {
				expect(selectedObjectKey(model)).toEqual({ sheet: 0, key })
				expect(document.activeElement?.getAttribute("data-object-key")).toBe(String(key))
			})
			expect(focus).not.toHaveBeenCalled()

			const shape = document.activeElement

			if (shape === null) throw new Error("nothing focused")

			// Focus is asked for while nothing holds it: the dialog around the view takes it soon after.
			focus.mockImplementation(() => {
				expect(document.activeElement).toBe(document.body)
			})
			fireEvent.keyDown(shape, { key: "z", code: "KeyZ", ctrlKey: true })
			await waitFor(() => {
				expect(shape.isConnected).toBe(false)
			})
			expect(focus).toHaveBeenCalledTimes(1)
			expect(selectedObjectKey(model)).toBeNull()
		})
	}

	it("leaves focus on the tab that shows another sheet", async () => {
		const { model, focus } = await mount()

		await findObject("Company logo")
		act(() => {
			selectObject(model, { sheet: 0, key: 0 })
		})

		const tab = screen.getByRole("button", { name: "After the grid" })

		tab.focus()

		const other = model.getSnapshot().sheets[1]?.id ?? -1

		await act(() => model.showSheet(other))
		await waitFor(() => {
			expect(selectedObjectKey(model)).toBeNull()
		})
		expect(document.activeElement).toBe(tab)
		expect(focus).not.toHaveBeenCalled()
	})

	it("reads no further picture and reports nothing once the view closes during a batch", async () => {
		const { model } = await mount({ pictures: [] })
		const error = vi.spyOn(toast, "error")
		const first = new File([PNG], "first.png", { type: "image/png" })
		const second = new File([PNG], "second.png", { type: "image/png" })
		const read = Promise.withResolvers<ArrayBuffer>()
		const firstRead = vi.spyOn(first, "arrayBuffer").mockReturnValue(read.promise)
		const secondRead = vi.spyOn(second, "arrayBuffer").mockResolvedValue(PNG.slice().buffer)

		pickFiles([first, second])
		await waitFor(() => {
			expect(firstRead).toHaveBeenCalled()
		})
		cleanup()
		sessionOf(model).close()
		read.resolve(PNG.slice().buffer)
		await new Promise(resolve => setTimeout(resolve, 20))

		expect(secondRead).not.toHaveBeenCalled()
		expect(error).not.toHaveBeenCalled()
		error.mockRestore()
	})

	it("inserts the pictures that follow a refused one", async () => {
		const { model } = await mount({ pictures: [] })
		const error = vi.spyOn(toast, "error").mockReturnValue("")
		const good = new File([PNG], "good.png", { type: "image/png" })

		vi.spyOn(good, "arrayBuffer").mockResolvedValue(PNG.slice().buffer)
		pickFiles([new File([PNG], "photo.heic", { type: "image/heic" }), good])
		await waitFor(() => {
			expect(model.layout(0)?.extensions?.drawings?.objects).toHaveLength(1)
		})
		expect(error).toHaveBeenCalledTimes(1)
		error.mockRestore()
	})
})

describe("sheet objects and form controls together", () => {
	async function mountBoth(): Promise<{ model: SheetGridModel; picture: HTMLElement; control: HTMLElement }> {
		const { model } = await mount({ viewed: true })

		await act(() =>
			model.command({
				type: "formControl.insert",
				sheet: 0,
				kind: "checkBox",
				from: { row: 8, col: 1, rowOff: 0, colOff: 0 },
				text: "Done"
			})
		)

		return { model, picture: await findObject("Company logo"), control: await findControl() }
	}

	async function findControl(): Promise<HTMLElement> {
		return waitFor(() => {
			const found = document.querySelector<HTMLElement>("[data-control-key]")

			if (found === null) throw new Error("no control")

			return found
		})
	}

	const isSelected = (element: HTMLElement): boolean => element.dataset["selected"] !== undefined

	it("drops the object's selection when a control is selected, and its commands from the menu", async () => {
		const { model, picture, control } = await mountBoth()

		fireEvent.pointerDown(picture, { button: 0, pointerId: 1, pointerType: "mouse" })
		expect(isSelected(picture)).toBe(true)

		fireEvent.pointerDown(control, { button: 2, pointerId: 1, pointerType: "mouse" })
		expect(isSelected(control)).toBe(true)
		expect(isSelected(picture)).toBe(false)
		expect(selectedObjectKey(model)).toBeNull()

		fireEvent.contextMenu(control)
		expect(await screen.findByRole("menuitem", { name: "Delete control" })).toBeDefined()
		expect(screen.queryByRole("menuitem", { name: "Delete object" })).toBeNull()
	})

	it("drops the control's selection when an object is selected, for good", async () => {
		const { model, picture, control } = await mountBoth()

		fireEvent.pointerDown(control, { button: 0, ctrlKey: true, pointerId: 1, pointerType: "mouse" })
		expect(isSelected(control)).toBe(true)

		fireEvent.pointerDown(picture, { button: 0, pointerId: 1, pointerType: "mouse" })
		expect(isSelected(picture)).toBe(true)
		expect(isSelected(control)).toBe(false)

		act(() => {
			selectObject(model, null)
		})
		expect(isSelected(control)).toBe(false)
	})

	it("selects an inserted control instead of the object", async () => {
		const { model } = await mount({ viewed: true })
		const picture = await findObject("Company logo")

		fireEvent.pointerDown(picture, { button: 0, pointerId: 1, pointerType: "mouse" })
		act(() => {
			requestFormControl(model, "button")
		})
		expect(isSelected(await findControl())).toBe(true)
		expect(isSelected(picture)).toBe(false)
	})

	it("keeps a control selected when an object selected before it is deselected late", async () => {
		const { model, control } = await mountBoth()

		fireEvent.pointerDown(control, { button: 0, ctrlKey: true, pointerId: 1, pointerType: "mouse" })
		act(() => {
			selectObject(model, null)
		})
		expect(isSelected(control)).toBe(true)
	})
})

describe("operated form controls", () => {
	type Kind = "spinner" | "checkBox" | "optionButton"

	// A sheet with a control of each of `kinds` (key: its place), the commands operating them and what was refused.
	async function mountControls(kinds: readonly Kind[], bindings: SheetKeyBindings = {}) {
		const { model } = await mount({ viewed: true, pictures: [], bindings })

		for (const [k, kind] of kinds.entries()) {
			const inserted = await act(() =>
				model.command({
					type: "formControl.insert",
					sheet: 0,
					kind,
					from: { row: 1 + 4 * k, col: 1, rowOff: 0, colOff: 0 },
					text: `Control ${String(k)}`
				})
			)

			expect(inserted.ok).toBe(true)
		}

		const refused: SheetRefusal[] = []

		model.setRefusalHandler(refusal => {
			refused.push(refusal)
		})

		await waitFor(() => {
			expect(document.querySelectorAll("[data-control-key]")).toHaveLength(kinds.length)
		})

		const command = vi.spyOn(model, "command")

		return {
			model,
			refused,
			sent: () => command.mock.calls.flatMap(([sent]) => (sent.type === "formControl.set" ? [[sent.key, sent.value]] : [])),
			command
		}
	}

	function part(key: number, selector: string): HTMLElement {
		const found = document.querySelector<HTMLElement>(`[data-control-key="${String(key)}"] ${selector}`)

		if (found === null) throw new Error(`no ${selector} in control ${String(key)}`)

		return found
	}

	const spun = (): string | null => part(0, '[role="spinbutton"]').getAttribute("aria-valuenow")
	const checked = (key: number): string | null => part(key, "[aria-checked]").getAttribute("aria-checked")
	const up = (): void => {
		fireEvent.click(part(0, '[role="spinbutton"] > div'))
	}

	// Every command sent, those sent meanwhile included, answered and its values read.
	async function answered(model: SheetGridModel): Promise<void> {
		await act(async () => {
			await model.answered()
			await model.session.query("formControl.values", { sheet: 0 })
		})
	}

	// The states a save asked for now holds, read from the file it writes.
	async function savedStates(model: SheetGridModel): Promise<number[]> {
		const saved = await act(async () => {
			await model.entriesSent()

			return sessionOf(model).save()
		})

		if (!saved.ok) throw new Error("not saved")

		const reopened = await openGrid(saved.bytes, "xlsx")

		await reopened.session.layout(0)

		return stateOf(reopened)
	}

	async function stateOf(model: SheetGridModel): Promise<number[]> {
		return ((await model.session.query("formControl.values", { sheet: 0 }))?.values ?? []).map(value => value.value)
	}

	async function spinnerAt(value: number) {
		const mounted = await mountControls(["spinner"])
		const stamp = mounted.model.layout(0)?.extensions?.formControls?.controls[0]?.stamp ?? ""

		await act(() => mounted.model.command({ type: "formControl.set", sheet: 0, key: 0, stamp, value }))
		await waitFor(() => {
			expect(spun()).toBe(String(value))
		})
		mounted.command.mockClear()

		return mounted
	}

	it("undoes with the key set for it while a control has the focus", async () => {
		const { model } = await mountControls(["checkBox"], { undo: "alt+backspace" })
		const undo = vi.spyOn(model, "undo")
		const box = part(0, "[aria-checked]")

		fireEvent.keyDown(box, { key: "z", code: "KeyZ", ctrlKey: true })
		expect(undo).not.toHaveBeenCalled()
		fireEvent.keyDown(box, { key: "Backspace", code: "Backspace", altKey: true })
		expect(undo).toHaveBeenCalledOnce()
		await answered(model)
	})

	it("counts each of several quick clicks on a spin button", async () => {
		const { model, refused, sent } = await spinnerAt(5)

		up()
		expect(spun()).toBe("6")
		up()
		up()
		expect(spun()).toBe("8")

		await answered(model)

		expect(await stateOf(model)).toEqual([8])
		expect(spun()).toBe("8")
		expect(refused).toEqual([])
		expect(sent()).toEqual([
			[0, 6],
			[0, 7],
			[0, 8]
		])
	})

	it("shows the file's value again once a click was read, so an undo shows", async () => {
		const { model } = await spinnerAt(5)

		up()
		await answered(model)
		await act(() => model.undo())
		await waitFor(() => {
			expect(spun()).toBe("5")
		})
	})

	it("undoes several quick clicks made before the first was answered as one step, which can be redone", async () => {
		const { model, refused } = await spinnerAt(5)

		up()
		up()
		up()
		await act(() => model.undo())

		expect(await stateOf(model)).toEqual([5])
		await waitFor(() => {
			expect(spun()).toBe("5")
		})
		expect(model.getSnapshot().state.canRedo).toBe(true)

		await act(() => model.redo())
		expect(await stateOf(model)).toEqual([8])
		expect(refused).toEqual([])
	})

	it("keeps what is typed into the linked cell after quick clicks", async () => {
		const { model } = await spinnerAt(5)
		const stamp = model.layout(0)?.extensions?.formControls?.controls[0]?.stamp ?? ""

		await act(() => model.command({ type: "formControl.format", sheet: 0, key: 0, stamp, format: { link: "$D$1" } }))
		await act(() =>
			model.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(3), inputs: ["5"] }
			})
		)
		await waitFor(() => {
			expect(spun()).toBe("5")
		})

		up()
		up()
		await act(() =>
			model.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(3), inputs: ["100"] }
			})
		)

		expect(await stateOf(model)).toEqual([100])
		await waitFor(() => {
			expect(spun()).toBe("100")
		})
	})

	it("saves every click made before the save was asked for", async () => {
		const { model } = await spinnerAt(5)

		up()
		up()
		up()

		expect(await savedStates(model)).toEqual([8])
	})

	it("saves each of several controls pressed before the save was asked for", async () => {
		const { model } = await mountControls(["checkBox", "checkBox", "checkBox"])

		for (const key of [0, 1, 2]) fireEvent.click(part(key, "[aria-checked]"))

		expect(await savedStates(model)).toEqual([1, 1, 1])
	})

	it("goes back to the file's value when a click is refused, saying so once", async () => {
		const { model, sent, command, refused } = await spinnerAt(5)

		command.mockResolvedValue({
			ok: false,
			refusal: { reason: "protectedSheet", detail: "cells" },
			state: model.getSnapshot().state
		})
		up()
		up()
		expect(spun()).toBe("7")

		await waitFor(() => {
			expect(spun()).toBe("5")
		})
		expect(sent()).toEqual([
			[0, 6],
			[0, 7]
		])
		expect(refused).toEqual([{ reason: "protectedSheet", detail: "cells" }])

		command.mockRestore()
		up()
		expect(spun()).toBe("6")
	})

	it("toggles an unlinked check box twice without a refusal", async () => {
		const { model, refused } = await mountControls(["checkBox"])

		fireEvent.click(part(0, "[aria-checked]"))
		expect(checked(0)).toBe("true")
		fireEvent.click(part(0, "[aria-checked]"))
		expect(checked(0)).toBe("false")

		await answered(model)

		expect(await stateOf(model)).toEqual([0])
		expect(checked(0)).toBe("false")
		expect(refused).toEqual([])
	})

	it("shows one option button of a group chosen while quick presses are on their way", async () => {
		const { model, refused } = await mountControls(["optionButton", "optionButton", "optionButton"])

		for (const key of [0, 1, 2]) {
			fireEvent.click(part(key, "[aria-checked]"))
			expect([checked(0), checked(1), checked(2)]).toEqual([0, 1, 2].map(other => String(other === key)))
		}

		await answered(model)

		expect(await stateOf(model)).toEqual([0, 0, 1])
		expect([checked(0), checked(1), checked(2)]).toEqual(["false", "false", "true"])
		expect(refused).toEqual([])
	})

	it("operates no other control when one listed before those pressed is deleted meanwhile", async () => {
		const { model, refused } = await mountControls(["checkBox", "checkBox", "checkBox"])
		const stamp = model.layout(0)?.extensions?.formControls?.controls[0]?.stamp ?? ""

		void model.command({ type: "formControl.delete", sheet: 0, key: 0, stamp })
		fireEvent.click(part(2, "[aria-checked]"))
		fireEvent.click(part(1, "[aria-checked]"))
		await answered(model)

		expect(await stateOf(model)).toEqual([0, 0])
		expect([checked(0), checked(1)]).toEqual(["false", "false"])
		expect(refused).toEqual([])
	})
})

describe("sheet objects logic", () => {
	const object = (alt: string, name: string, kind: SheetDrawingObject["kind"]): SheetDrawingObject => ({
		key: 0,
		stamp: "0:0:0",
		kind,
		name,
		alt,
		hidden: false,
		noMove: false,
		noResize: false,
		anchor: { mode: "absolute", x: 0, y: 0, cx: 1, cy: 1 }
	})

	it("locks objects on a sheet whose protection does not allow editing them", () => {
		expect(objectsEditable(null)).toBe(true)
		expect(objectsEditable({ protection: null } as never)).toBe(true)
		expect(objectsEditable({ protection: { hasPassword: false, allows: new Set(["objects"]) } } as never)).toBe(true)
		expect(objectsEditable({ protection: { hasPassword: false, allows: new Set(["sort"]) } } as never)).toBe(false)
	})

	it("names an object by its alt text, else its name, else what it is", () => {
		const t = (key: string): string => key

		expect(objectLabel(object("Logo", "Picture 1", "picture"), t)).toBe("Logo")
		expect(objectLabel(object(" ", "Picture 1", "picture"), t)).toBe("Picture 1")
		expect(objectLabel(object("", "", "chart"), t)).toBe("previewSheetObjectChart")
	})

	it("lists every WordArt look once, each with its own label", () => {
		expect(new Set(WORDART_ENTRIES.map(entry => entry.style)).size).toBe(WORDART_ENTRIES.length)
		expect(new Set(WORDART_ENTRIES.map(entry => entry.key)).size).toBe(WORDART_ENTRIES.length)
	})

	it("says what a refused picture is with the workbook's own words", () => {
		expect(pictureRefusalKey("format")).toBe("previewSheetObjectFormat")
		expect(pictureRefusalKey("full")).toBe("previewSheetObjectFailed")
	})
})
