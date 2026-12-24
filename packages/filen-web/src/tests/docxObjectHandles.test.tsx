// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
	DOCX_EDITOR_COMMANDS,
	NO_REVIEW,
	NO_VALUES,
	type DocxDrawingContext,
	type DocxEditorSnapshot,
	type DocxFieldContext
} from "@filen/office/core/docx/edit"
import type { PagedEditor, PagedEditorEvent } from "@filen/office/core/docx/paged"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import { drawingItems, slotCommands } from "@/features/preview/components/docxEditor.logic"
import { drawingCrop, setDrawingCrop } from "@/features/preview/components/docxDrawingCrop"
import { DocxDrawingPress, DocxObjectHandles } from "@/features/preview/components/docxObjectHandles"
import { DocxDrawingMenu, DocxPictureCrop } from "@/features/preview/components/docxDrawingMenu"
import { DocxFieldChip } from "@/features/preview/components/docxFieldChip"
import { setNumberRegion } from "@/tests/support/numberRegion"
import "@/lib/i18n"

// Pictures on the pages: a press selects one and shows its frame and handles; a handle drags into one resize,
// crop mode into one crop; the Picture group's buttons (no cropping in Mobile view); and the chip at a field.

const EMU = 9525
const BOX = { x: 10, y: 20, width: 100, height: 50 }

function drawingAt(pos: number, extra: Partial<DocxDrawingContext> = {}): DocxDrawingContext {
	return {
		kind: "picture",
		anchored: false,
		wrap: "inline",
		cx: BOX.width * EMU,
		cy: BOX.height * EMU,
		x: null,
		y: null,
		relH: "column",
		relV: "paragraph",
		rotation: 0,
		flipH: false,
		flipV: false,
		crop: { left: 0, top: 0, right: 0, bottom: 0 },
		altText: "",
		resizable: true,
		rotatable: true,
		placeable: true,
		croppable: true,
		fillable: false,
		outlinable: true,
		orderable: false,
		fill: null,
		line: null,
		lineWidth: null,
		text: null,
		lockAspect: false,
		pos,
		...extra
	}
}

function fakeEditor(): { editor: PagedEditor; select: ReturnType<typeof vi.fn> } {
	const listeners = new Set<(event: PagedEditorEvent) => void>()
	let selected: DocxDrawingContext | null = null
	const snapshot = {
		context: { drawing: null as DocxDrawingContext | null, drawings: null as readonly number[] | null },
		enabled: Object.fromEntries(DOCX_EDITOR_COMMANDS.map(command => [command.type, true])) as DocxEditorSnapshot["enabled"]
	}

	const select = vi.fn((hit: { pos: number }) => {
		selected = drawingAt(hit.pos)
		snapshot.context = { drawing: selected, drawings: null }

		for (const listener of listeners) {
			listener({ type: "selection" })
		}

		return true
	})
	const editor = {
		activeStory: 0,
		body: { session: { story: { story: { index: 0 } } } },
		state: { doc: { nodeAt: () => ({ isTextblock: false, isInline: true }) } },
		// Nothing laid out: a picture keeps the box its press found.
		settled: false,
		page: () => undefined,
		edits: { model: { parts: [] } },
		layout: { objects: {} },
		geometry: { locate: () => undefined },
		subscribe: (listener: (event: PagedEditorEvent) => void) => {
			listeners.add(listener)

			return () => listeners.delete(listener)
		},
		snapshot: () => snapshot,
		selection: () => ({
			from: selected?.pos ?? 1,
			to: selected?.pos ?? 1,
			anchor: 1,
			head: 1,
			empty: selected === null,
			node: selected !== null
		}),
		select,
		exitStory: vi.fn()
	} as unknown as PagedEditor

	return { editor, select }
}

function press(kind: "drawing" | "field" | "noteRef", extra: Partial<DocxObjectPress> = {}, part?: string): DocxObjectPress {
	return {
		hit: { kind, story: 0, pos: 5, box: BOX, ...(part === undefined ? {} : { part }) },
		page: 0,
		x: 50,
		y: 40,
		clientX: 50,
		clientY: 40,
		pointerType: "mouse",
		pointerId: 1,
		clicks: 1,
		shiftKey: false,
		...extra
	}
}

function found(root: ParentNode, selector: string): Element {
	const element = root.querySelector(selector)

	if (element === null) {
		throw new Error(`no ${selector}`)
	}

	return element
}

const PAGE = { index: 0, width: 816, height: 1056, zoom: 1 }

function pointer(type: string, clientX: number, clientY: number): void {
	window.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, clientY, bubbles: true }))
}

function snapshot(
	drawing: DocxDrawingContext | null,
	enabled: Partial<DocxEditorSnapshot["enabled"]> = {},
	field: DocxFieldContext | null = null
): DocxEditorSnapshot {
	return {
		version: 1,
		readOnly: false,
		readOnlyReasons: [],
		dirty: false,
		canUndo: false,
		canRedo: false,
		selection: { empty: true, from: 1, to: 1, locked: null, paragraphs: 1 },
		formats: { bold: "off", italic: "off", underline: "off", strike: "off" },
		paragraph: { style: "normal", styleName: null, styleId: null, characterStyleId: null, align: "start", list: "none", level: null },
		values: NO_VALUES,
		context: {
			story: { kind: "body", index: 0 },
			table: null,
			drawing,
			drawings: null,
			control: null,
			field,
			link: null,
			comment: null,
			equation: null
		},
		review: NO_REVIEW,
		enabled: {
			...(Object.fromEntries(DOCX_EDITOR_COMMANDS.map(command => [command.type, true])) as DocxEditorSnapshot["enabled"]),
			...enabled
		}
	}
}

afterEach(() => {
	cleanup()
})

describe("DocxObjectHandles", () => {
	it("selects the picture pressed and frames it with its handles", () => {
		const { editor, select } = fakeEditor()
		const { container } = render(
			<DocxObjectHandles
				page={PAGE}
				editor={editor}
				press={press("drawing")}
				readOnly={false}
				execute={vi.fn()}
			/>
		)

		expect(select).toHaveBeenCalledWith(expect.objectContaining({ pos: 5, atom: true }))
		expect(container.querySelectorAll("[data-fo-object-frame]").length).toBe(1)
		expect(container.querySelectorAll("[data-fo-handle]").length).toBe(8)
	})

	it("adds a drawing pressed with shift to the one selected, starting no drag", () => {
		const { editor, select } = fakeEditor()
		const execute = vi.fn()
		const { rerender } = render(
			<DocxObjectHandles
				page={PAGE}
				editor={editor}
				press={press("drawing")}
				readOnly={false}
				execute={execute}
			/>
		)

		rerender(
			<DocxObjectHandles
				page={PAGE}
				editor={editor}
				press={press("drawing", { shiftKey: true, clientX: 60 })}
				readOnly={false}
				execute={execute}
			/>
		)

		expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ pos: 5, atom: true }), true)
		pointer("pointermove", 90, 60)
		pointer("pointerup", 90, 60)
		expect(execute).not.toHaveBeenCalled()
	})

	it("resizes the picture by a handle dragged, in one command", () => {
		const { editor } = fakeEditor()
		const execute = vi.fn()
		const { container } = render(
			<DocxObjectHandles
				page={PAGE}
				editor={editor}
				press={press("drawing")}
				readOnly={false}
				execute={execute}
			/>
		)
		const handle = found(container, "[data-fo-handle='se']")

		act(() => {
			fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 110, clientY: 70 })
			pointer("pointermove", 130, 80)
		})

		expect((found(container, "[data-fo-object-frame]") as HTMLElement).style.width).toBe("120px")

		act(() => {
			pointer("pointerup", 130, 80)
		})

		expect(execute).toHaveBeenCalledTimes(1)
		expect(execute).toHaveBeenCalledWith({ type: "drawing.resize", cx: 120 * EMU, cy: 60 * EMU })
	})

	it("crops a side in crop mode, and drags nothing while read-only", () => {
		const { editor } = fakeEditor()
		const execute = vi.fn()
		const view = render(
			<DocxObjectHandles
				page={PAGE}
				editor={editor}
				press={press("drawing")}
				readOnly={false}
				execute={execute}
			/>
		)

		// Another editor's crop mode is its own.
		act(() => {
			setDrawingCrop(vi.fn(), 5)
		})

		expect(view.container.querySelectorAll("[data-fo-crop-handle]").length).toBe(0)

		act(() => {
			setDrawingCrop(execute, 5)
		})

		expect(view.container.querySelectorAll("[data-fo-crop-handle]").length).toBe(8)
		expect(view.container.querySelector("[data-fo-crop-picture]")).not.toBeNull()

		act(() => {
			fireEvent.pointerDown(found(view.container, "[data-fo-crop-handle='e']"), {
				button: 0,
				pointerId: 1,
				clientX: 110,
				clientY: 45
			})
			pointer("pointermove", 100, 45)
			pointer("pointerup", 100, 45)
		})

		expect(execute).toHaveBeenCalledWith({ type: "drawing.crop", left: 0, top: 0, right: 10_000, bottom: 0 })
		cleanup()

		const readOnly = render(
			<DocxObjectHandles
				page={PAGE}
				editor={fakeEditor().editor}
				press={press("drawing")}
				readOnly
				execute={execute}
			/>
		)

		expect(readOnly.container.querySelectorAll("[data-fo-handle], [data-fo-crop-handle]").length).toBe(0)
	})

	it("selects a picture pressed in Mobile view, where the pages' handles are not", () => {
		const { editor, select } = fakeEditor()
		const onPressDone = vi.fn()

		render(
			<DocxDrawingPress
				editor={editor}
				snapshot={undefined}
				surface="reflow"
				container={null}
				zoom={1}
				readOnly={false}
				execute={vi.fn()}
				press={press("drawing", { page: -1 })}
				onPressDone={onPressDone}
				inputRequest={null}
				requestInput={vi.fn()}
				onInputDone={vi.fn()}
			/>
		)

		expect(select).toHaveBeenCalledWith(expect.objectContaining({ pos: 5, atom: true }))
		expect(onPressDone).toHaveBeenCalled()
	})
})

describe("DocxDrawingMenu and DocxPictureCrop", () => {
	function renderGroup(surface: "pages" | "reflow", readOnly = false, drawing?: DocxDrawingContext) {
		const execute = vi.fn()
		const requestInput = vi.fn()

		render(
			<DocxDrawingMenu
				commands={slotCommands("picture")}
				items={drawingItems(slotCommands("picture"), surface, drawing)}
				theme={[]}
				snapshot={snapshot(drawingAt(5))}
				readOnly={readOnly}
				apple={false}
				execute={execute}
				surface={surface}
				inputRequest={null}
				requestInput={requestInput}
				onInputDone={vi.fn()}
			/>
		)

		return { execute, requestInput }
	}

	it("offers wrap, rotate, crop, alt text and delete for the selected picture", async () => {
		const { execute, requestInput } = renderGroup("pages")

		fireEvent.click(screen.getByRole("button", { name: "Crop" }))
		expect(drawingCrop(execute)).toBe(5)
		expect(drawingCrop(vi.fn())).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Crop" }))
		expect(drawingCrop(execute)).toBeNull()
		fireEvent.click(screen.getByRole("button", { name: "Alt text…" }))
		expect(requestInput).toHaveBeenLastCalledWith("drawing.altText")
		fireEvent.click(screen.getByRole("button", { name: "Delete picture" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.delete" })
		fireEvent.click(screen.getByRole("button", { name: "Wrap text" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Square" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.wrap", mode: "square" })
		fireEvent.click(screen.getByRole("button", { name: "Rotate" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Rotate left 90°" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.rotate", by: 270 })
	})

	it("writes the outline weights as the browser's region does", async () => {
		setNumberRegion("de-DE")
		renderGroup("pages", false, drawingAt(5))
		fireEvent.click(screen.getByRole("button", { name: "Shape outline" }))

		expect(await screen.findByRole("button", { name: "1,5 pt" })).toBeTruthy()
	})

	it("offers a shape's fill, outline, text and stacking order, and none of them for a picture", async () => {
		const execute = vi.fn()
		const requestInput = vi.fn()
		const shape = drawingAt(7, {
			kind: "textbox",
			anchored: true,
			wrap: "inFront",
			croppable: false,
			fillable: true,
			outlinable: true,
			orderable: true,
			fill: "FF0000",
			text: "Note"
		})
		const commands = slotCommands("picture")

		expect(drawingItems(commands, "pages", drawingAt(5))).not.toContain("drawing.fill")
		expect(drawingItems(commands, "pages", drawingAt(5))).not.toContain("drawing.text")
		expect(drawingItems(commands, "pages", shape)).toEqual([
			"drawing.fill",
			"drawing.outline",
			"drawing.text",
			"drawing.wrap",
			"drawing.order",
			"drawing.rotate",
			"drawing.crop",
			"drawing.altText",
			"drawing.delete"
		])

		render(
			<DocxDrawingMenu
				commands={commands}
				items={drawingItems(commands, "pages", shape)}
				theme={[]}
				snapshot={snapshot(shape)}
				readOnly={false}
				apple={false}
				execute={execute}
				surface="pages"
				inputRequest={null}
				requestInput={requestInput}
				onInputDone={vi.fn()}
			/>
		)

		fireEvent.click(screen.getByRole("button", { name: "Edit text…" }))
		expect(requestInput).toHaveBeenLastCalledWith("drawing.text")
		fireEvent.click(screen.getByRole("button", { name: "Arrange" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Bring to front" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.order", to: "front" })
		fireEvent.click(screen.getByRole("button", { name: "Shape fill" }))
		fireEvent.click(await screen.findByRole("button", { name: "Blue" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.fill", color: "0070C0" })
		fireEvent.click(screen.getByRole("button", { name: "Shape outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "No outline" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.outline", color: "none" })
		fireEvent.click(screen.getByRole("button", { name: "Shape outline" }))
		fireEvent.click(await screen.findByRole("button", { name: "1.5 pt" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "drawing.outline", width: 19050 })
	})

	it("leaves crop mode on Enter or Escape in the document only: never on one for the find field, a button or a dialog", () => {
		const execute = vi.fn()

		const props = {
			commands: slotCommands("picture"),
			snapshot: snapshot(drawingAt(5)),
			readOnly: false,
			apple: false,
			execute,
			surface: "pages" as const,
			inputRequest: null,
			requestInput: vi.fn(),
			onInputDone: vi.fn()
		}

		// The crop mode's keys are the ribbon's, whichever tab shows.
		render(
			<>
				<DocxPictureCrop {...props} />
				<DocxDrawingMenu
					{...props}
					items={drawingItems(props.commands, "pages")}
					theme={[]}
				/>
			</>
		)
		fireEvent.click(screen.getByRole("button", { name: "Crop" }))
		expect(drawingCrop(execute)).toBe(5)

		const press = (target: Element, key: string): KeyboardEvent => {
			const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })

			act(() => {
				target.dispatchEvent(event)
			})

			return event
		}
		const dialog = document.createElement("div")
		const find = document.createElement("input")
		const editor = document.createElement("div")
		const sink = document.createElement("textarea")

		const inDialog = document.createElement("input")

		dialog.setAttribute("role", "dialog")
		dialog.append(inDialog)
		editor.className = "fo-docx-editor"
		editor.append(sink)
		document.body.append(dialog, find, editor)

		for (const target of [inDialog, find, screen.getByRole("button", { name: "Crop" }), document.body]) {
			expect(press(target, "Enter").defaultPrevented).toBe(false)
			expect(drawingCrop(execute)).toBe(5)
		}

		expect(press(sink, "Escape").defaultPrevented).toBe(true)
		expect(drawingCrop(execute)).toBeNull()
		dialog.remove()
		find.remove()
		editor.remove()
	})

	it("shows no crop in Mobile view", () => {
		renderGroup("reflow")

		expect(screen.queryByRole("button", { name: "Crop" })).toBeNull()
		expect(screen.getByRole("button", { name: "Delete picture" })).toBeTruthy()
	})
})

describe("DocxFieldChip", () => {
	const field: DocxFieldContext = { type: "PAGE", updatable: true, toc: false, instruction: " PAGE ", refusal: null }

	function renderChip(enabled: Partial<DocxEditorSnapshot["enabled"]>, kind: "field" | "noteRef" = "field", clicks = 1, part?: "toc") {
		const { editor, select } = fakeEditor()
		const execute = vi.fn()
		const onPressDone = vi.fn()

		render(
			<DocxFieldChip
				editor={editor}
				snapshot={snapshot(null, enabled, { ...field, toc: part === "toc" })}
				surface="pages"
				container={document.body as HTMLDivElement}
				zoom={1}
				readOnly={false}
				execute={execute}
				press={press(kind, { clicks }, part)}
				onPressDone={onPressDone}
				inputRequest={null}
				requestInput={vi.fn()}
				onInputDone={vi.fn()}
			/>
		)

		return { select, execute, onPressDone }
	}

	it("goes to the note at once on a double click on a note mark", () => {
		const { execute, onPressDone } = renderChip({}, "noteRef", 2)

		expect(execute).toHaveBeenCalledWith({ type: "note.goto" })
		expect(onPressDone).toHaveBeenCalled()
	})

	it("goes to the note of a note reference pressed", () => {
		const { select, execute, onPressDone } = renderChip({}, "noteRef")

		expect(select).toHaveBeenCalledWith(expect.objectContaining({ pos: 5, atom: false }))
		fireEvent.click(screen.getByRole("button", { name: "Go to note" }))
		expect(execute).toHaveBeenCalledWith({ type: "note.goto" })
		expect(onPressDone).toHaveBeenCalled()
		cleanup()

		renderChip({ "note.goto": false }, "noteRef")
		expect(screen.queryByRole("button", { name: "Go to note" })).toBeNull()
	})

	it("puts the caret at the field and updates it", () => {
		const { select, execute, onPressDone } = renderChip({})

		expect(select).toHaveBeenCalledWith(expect.objectContaining({ pos: 5, atom: false }))
		fireEvent.click(screen.getByRole("button", { name: "Update field" }))
		expect(execute).toHaveBeenCalledWith({ type: "field.update" })
		expect(onPressDone).toHaveBeenCalled()
	})

	// The container's box is read when the chip is placed, not kept from an earlier press on the same element.
	it("places the chip from where the container is at each press", () => {
		const { editor } = fakeEditor()
		const container = document.createElement("div")
		let left = 100
		let top = 20

		vi.spyOn(container, "getBoundingClientRect").mockImplementation(() => new DOMRect(left, top, 800, 600))
		document.body.append(container)

		const props = {
			editor,
			snapshot: snapshot(null, {}, field),
			surface: "pages",
			container,
			zoom: 1,
			readOnly: false,
			execute: vi.fn(),
			onPressDone: vi.fn(),
			inputRequest: null,
			requestInput: vi.fn(),
			onInputDone: vi.fn()
		} as const
		const { rerender } = render(
			<DocxFieldChip
				{...props}
				press={press("field", { clientX: 300, clientY: 200 })}
			/>
		)
		const chip = (): HTMLElement => screen.getByRole("toolbar", { name: "Field actions" })

		expect([chip().style.left, chip().style.top]).toEqual(["200px", "194px"])

		left = 40
		top = 60
		rerender(
			<DocxFieldChip
				{...props}
				press={press("field", { clientX: 300, clientY: 200 })}
			/>
		)

		expect([chip().style.left, chip().style.top]).toEqual(["260px", "154px"])
		container.remove()
	})

	const escape = (target: Element): KeyboardEvent => {
		const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })

		act(() => {
			target.dispatchEvent(event)
		})

		return event
	}

	it("takes the Escape that dismisses it, never one with no chip shown", () => {
		const shown = renderChip({})
		const heard = vi.fn()

		document.addEventListener("keydown", heard)
		expect(escape(document.body).defaultPrevented).toBe(true)
		expect(heard).not.toHaveBeenCalled()
		expect(shown.onPressDone).toHaveBeenCalledTimes(1)
		cleanup()

		const hidden = renderChip({ "field.update": false })

		expect(escape(document.body).defaultPrevented).toBe(false)
		expect(heard).toHaveBeenCalledTimes(1)
		expect(hidden.onPressDone).toHaveBeenCalledTimes(1)
		document.removeEventListener("keydown", heard)
	})

	it("leaves an Escape in its menu to the menu", async () => {
		const { onPressDone } = renderChip({}, "field", 1, "toc")

		fireEvent.click(screen.getByRole("button", { name: "Update table" }))
		escape(await screen.findByRole("menuitem", { name: "Update page numbers only" }))
		expect(onPressDone).not.toHaveBeenCalled()
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		expect(screen.getByRole("toolbar", { name: "Field actions" })).toBeTruthy()
	})

	it("is not shown while updating is off (layout resting)", () => {
		renderChip({ "field.update": false })

		expect(screen.queryByRole("button", { name: "Update field" })).toBeNull()
	})
})
