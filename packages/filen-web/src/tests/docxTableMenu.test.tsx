// @vitest-environment happy-dom

import "@/lib/i18n"
import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { DOCX_EDITOR_COMMANDS, NO_REVIEW, NO_VALUES, type DocxEditorSnapshot, type DocxTableContext } from "@filen/office/core/docx/edit"
import type { DocxTableBorder, PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxObjectPress } from "@filen/office/react/docx/editor"
import { slotCommands, themeSwatches } from "@/features/preview/components/docxEditor.logic"
import type { DocxTableTabProps } from "@/features/preview/components/docxTableMenu"
import { fakeInstance } from "@/tests/support/fakeInstance"

// The Table tab's groups and dialogs, and dragging a column border (its direction turned in a
// right-to-left table).

const border = vi.hoisted(() => ({ value: undefined as import("@filen/office/core/docx/paged").DocxTableBorder | undefined }))

vi.mock("@filen/office/core/docx/paged", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/paged")>("@filen/office/core/docx/paged")),
	tableBorderOf: () => border.value,
	tableBorderCaret: (_editor: unknown, hit: { pos: number }, at: object) => ({ ...at, pos: hit.pos + 3 })
}))

const {
	DocxTablePropertiesDialog,
	DocxTableSplitDialog,
	TableAlignment,
	TableCellSize,
	TableData,
	TableDesign,
	TableMerge,
	TableRowsColumns
} = await import("@/features/preview/components/docxTableMenu")
const { DocxTableBorderDrag } = await import("@/features/preview/components/docxTableBorderDrag")

const TABLE: DocxTableContext = {
	rows: 2,
	columns: 3,
	fromRow: 0,
	toRow: 1,
	fromColumn: 1,
	toColumn: 2,
	mergeable: false,
	splittable: true,
	headerRow: true,
	styleId: "TableGrid",
	depth: 0,
	widths: [2000, 2000, 2000],
	rtl: false,
	align: "center",
	vAlign: null,
	shading: "FF0000",
	textDirection: "lrTb",
	rowHeight: 0,
	rowHeightRule: "auto",
	rowBreaks: true,
	cellMargins: { top: 0, bottom: 0, left: 115, right: 115 },
	ownMargins: null,
	autoFit: "contents",
	styleOptions: { headerRow: true, totalRow: false, bandedRows: true, firstColumn: true, lastColumn: false, bandedColumns: false },
	styles: [
		{ id: "TableGrid", name: "Table Grid" },
		{ id: "GridTable4", name: "Grid Table 4" }
	]
}

function snapshot(table: DocxTableContext | null, enabled: Partial<DocxEditorSnapshot["enabled"]> = {}): DocxEditorSnapshot {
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
			table,
			drawing: null,
			drawings: null,
			control: null,
			field: null,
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

// The Table tab's groups, as the ribbon places them.
function renderGroups(
	state: DocxEditorSnapshot,
	readOnly = false,
	theme: DocxTableTabProps["theme"] = [],
	commandHeld?: DocxTableTabProps["commandHeld"]
) {
	const execute = vi.fn()
	const props = {
		commands: slotCommands("table"),
		snapshot: state,
		readOnly,
		apple: false,
		execute,
		surface: "pages" as const,
		theme,
		commandHeld,
		inputRequest: null,
		requestInput: vi.fn(),
		onInputDone: vi.fn()
	}

	render(
		<>
			<TableRowsColumns {...props} />
			<TableDesign {...props} />
			<TableAlignment {...props} />
			<TableCellSize {...props} />
			<TableMerge {...props} />
			<TableData {...props} />
		</>
	)

	return { execute, requestInput: props.requestInput }
}

afterEach(() => {
	cleanup()
	border.value = undefined
})

describe("the Table tab's groups", () => {
	it("switch the header row and set the table's and the cells' alignment, as the table has them", async () => {
		const { execute } = renderGroups(snapshot(TABLE))

		expect(screen.getByRole("button", { name: "Header row" }).getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(screen.getByRole("button", { name: "Header row" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.row.header" })
		fireEvent.click(screen.getByRole("button", { name: "Table alignment" }))
		expect((await screen.findByRole("menuitemradio", { name: "Center" })).getAttribute("aria-checked")).toBe("true")
		fireEvent.click(screen.getByRole("menuitemradio", { name: "End" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.align", align: "end" })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Cell alignment" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Bottom" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.cell.vAlign", align: "bottom" })
	})

	it("show nothing outside a table, and nothing that writes while read-only", () => {
		renderGroups(snapshot(null))
		expect(screen.queryByRole("button", { name: "Header row" })).toBeNull()
		cleanup()

		renderGroups(snapshot(TABLE), true)
		expect(screen.getByRole("button", { name: "Insert row above" }).hasAttribute("disabled")).toBe(true)
		expect(screen.getByRole("button", { name: "Header row" }).hasAttribute("disabled")).toBe(true)
	})
})

describe("the Table tab's cell shading", () => {
	const theme = themeSwatches(() => "4472c4")
	const bar = (shading: DocxTableContext["shading"]): string | undefined => {
		cleanup()
		renderGroups(snapshot({ ...TABLE, shading }), false, theme)

		return screen.getByRole("button", { name: "Shading" }).querySelector<HTMLElement>("[style]")?.style.backgroundColor
	}

	it("shows the colour in effect on its button, a theme colour as the theme resolves it", () => {
		const tint = theme.flat().find(swatch => swatch.key.startsWith("theme:accent1/tint:"))

		if (tint === undefined) throw new Error("no tint")

		expect(bar("FF0000")?.toUpperCase()).toBe("#FF0000")
		expect(bar("theme:accent1")?.toUpperCase()).toBe("#4472C4")
		expect(bar(tint.key)?.toUpperCase()).toBe(`#${tint.rgb}`)
	})

	it("shows none for no colour, several colours or a theme colour the picker does not have", () => {
		expect(bar(null)).toBe("transparent")
		expect(bar("mixed")).toBe("transparent")
		expect(bar("theme:accent1/tint:1")).toBe("transparent")
	})
})

describe("the Table tab's borders, style options, AutoFit and text direction", () => {
	it("send the command each choice stands for, showing what the table has", async () => {
		const { execute, requestInput } = renderGroups(snapshot(TABLE))

		fireEvent.click(screen.getByRole("button", { name: "Borders" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Outside borders" }))
		expect(execute).toHaveBeenLastCalledWith({
			type: "table.borders",
			preset: "outside",
			border: { style: "single", size: 4, color: "auto" }
		})
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		// The pen's style and width go with the next preset.
		fireEvent.click(screen.getByRole("button", { name: "Border style" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Double" }))
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Border width" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "1.5 pt" }))
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Borders" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Top border" }))
		expect(execute).toHaveBeenLastCalledWith({
			type: "table.borders",
			preset: "top",
			border: { style: "double", size: 12, color: "auto" }
		})
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Style options" }))
		expect((await screen.findByRole("menuitemcheckbox", { name: "Banded rows" })).getAttribute("aria-checked")).toBe("true")
		fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Banded columns" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.styleOption", option: "bandedColumns", on: true })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "AutoFit" }))
		expect((await screen.findByRole("menuitemradio", { name: "AutoFit contents" })).getAttribute("aria-checked")).toBe("true")
		fireEvent.click(screen.getByRole("menuitemradio", { name: "AutoFit window" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.autoFit", mode: "window" })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Text direction" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Rotate text up" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.cell.textDirection", direction: "btLr" })
		fireEvent.click(screen.getByRole("button", { name: "Properties…" }))
		expect(requestInput).toHaveBeenLastCalledWith("table.row.height")
	})
})

describe("the Table tab's choices", () => {
	it("are off where the document's format does not hold them", async () => {
		renderGroups(snapshot(TABLE), false, [], command =>
			command.type === "table.borders"
				? command.border?.style !== "double"
				: command.type === "table.autoFit"
					? command.mode !== "contents"
					: !(command.type === "table.cell.textDirection" && command.direction === "btLr")
		)

		for (const [menu, off, on] of [
			["Text direction", "Rotate text up", "Rotate text down"],
			["AutoFit", "AutoFit contents", "AutoFit window"],
			["Border style", "Double", "Dotted"]
		] as const) {
			fireEvent.click(screen.getByRole("button", { name: menu }))
			expect((await screen.findByRole("menuitemradio", { name: off })).getAttribute("aria-disabled")).toBe("true")
			fireEvent.click(screen.getByRole("menuitemradio", { name: on }))
			await waitFor(() => {
				expect(screen.queryByRole("menu")).toBeNull()
			})
		}
	})
})

describe("the Table tab's Border Painter", () => {
	it("shares the editor's pen with the Borders menu and turns the painter on and off", async () => {
		const execute = vi.fn()
		const onPen = vi.fn()
		const onChange = vi.fn()
		const props = {
			commands: slotCommands("table"),
			snapshot: snapshot(TABLE),
			readOnly: false,
			apple: false,
			execute,
			surface: "pages" as const,
			theme: [],
			inputRequest: null,
			requestInput: vi.fn(),
			onInputDone: vi.fn()
		}
		const pen = { style: "dashed", size: 8, color: "00AA00" } as const
		const { rerender } = render(
			<TableDesign
				{...props}
				borders={{ pen, onPen, painter: { on: false, onChange } }}
			/>
		)
		const painter = screen.getByRole("button", { name: "Border painter" })

		expect(painter.getAttribute("aria-pressed")).toBe("false")
		fireEvent.click(painter)
		expect(onChange).toHaveBeenLastCalledWith(true)

		rerender(
			<TableDesign
				{...props}
				borders={{ pen, onPen, painter: { on: true, onChange } }}
			/>
		)
		expect(screen.getByRole("button", { name: "Border painter" }).getAttribute("aria-pressed")).toBe("true")
		fireEvent.click(screen.getByRole("button", { name: "Border painter" }))
		expect(onChange).toHaveBeenLastCalledWith(false)

		fireEvent.click(screen.getByRole("button", { name: "Borders" }))
		fireEvent.click(await screen.findByRole("menuitem", { name: "Left border" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.borders", preset: "left", border: pen })
		await waitFor(() => {
			expect(screen.queryByRole("menu")).toBeNull()
		})
		fireEvent.click(screen.getByRole("button", { name: "Border style" }))
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Double" }))
		expect(onPen).toHaveBeenLastCalledWith({ ...pen, style: "double" })
	})

	it("is not offered where the view cannot point at cell edges", () => {
		renderGroups(snapshot(TABLE))
		expect(screen.queryByRole("button", { name: "Border painter" })).toBeNull()
	})
})

describe("the Table tab's split, distribute and data tools", () => {
	it("runs Split table and Distribute rows, and asks for Sort, Formula and Convert to text", () => {
		const { execute, requestInput } = renderGroups(snapshot(TABLE))

		fireEvent.click(screen.getByRole("button", { name: "Split table" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.split" })
		fireEvent.click(screen.getByRole("button", { name: "Distribute rows" }))
		expect(execute).toHaveBeenLastCalledWith({ type: "table.distributeRows" })
		fireEvent.click(screen.getByRole("button", { name: "Sort…" }))
		expect(requestInput).toHaveBeenLastCalledWith("table.sort")
		fireEvent.click(screen.getByRole("button", { name: "Formula…" }))
		expect(requestInput).toHaveBeenLastCalledWith("insert.field", "formula")
		fireEvent.click(screen.getByRole("button", { name: "Convert to text…" }))
		expect(requestInput).toHaveBeenLastCalledWith("table.toText")
	})
})

describe("DocxTablePropertiesDialog", () => {
	it("sends what changed: the rows' height and breaking, the table's cell margins", () => {
		const execute = vi.fn()
		const onInputDone = vi.fn()

		render(
			<DocxTablePropertiesDialog
				table={TABLE}
				execute={execute}
				inputRequest={{ type: "table.row.height", nonce: 3 }}
				requestInput={vi.fn()}
				onInputDone={onInputDone}
			/>
		)

		const height = screen.getByRole("textbox", { name: /^Height/ })

		expect(height.hasAttribute("disabled")).toBe(true)
		fireEvent.click(screen.getByRole("switch", { name: "Allow row to break across pages" }))
		const [top, cellTop] = screen.getAllByRole("textbox", { name: /^Top/ })

		if (top === undefined || cellTop === undefined) throw new Error("no margin fields")

		fireEvent.change(top, { target: { value: "abc" } })
		expect(screen.getByRole("button", { name: "Apply" }).hasAttribute("disabled")).toBe(true)
		fireEvent.change(top, { target: { value: "0" } })
		// The cells' own margins: off while they are the table's.
		expect(cellTop.hasAttribute("disabled")).toBe(true)
		fireEvent.click(screen.getByRole("switch", { name: "Same as the whole table" }))
		fireEvent.change(cellTop, { target: { value: "0.1" } })
		fireEvent.click(screen.getByRole("button", { name: "Apply" }))
		expect(execute.mock.calls).toEqual([
			[{ type: "table.row.allowBreak", allow: false }],
			[{ type: "table.cell.margins", margins: { top: 144, bottom: 0, left: 115, right: 115 } }]
		])
		expect(onInputDone).toHaveBeenCalledWith(3)
	})

	it("names each set of margin fields", () => {
		render(
			<DocxTablePropertiesDialog
				table={TABLE}
				execute={vi.fn()}
				inputRequest={{ type: "table.row.height", nonce: 4 }}
				requestInput={vi.fn()}
				onInputDone={vi.fn()}
			/>
		)

		const table = within(screen.getByRole("group", { name: "Default cell margins" }))
		const cells = within(screen.getByRole("group", { name: "Cell margins" }))

		expect(table.getAllByRole("textbox")).toHaveLength(4)
		expect(table.queryByRole("switch")).toBeNull()
		expect(cells.getAllByRole("textbox")).toHaveLength(4)
		expect(cells.getByRole("switch", { name: "Same as the whole table" })).toBeTruthy()
	})
})

describe("DocxTableSplitDialog", () => {
	it("splits the cell into the rows and columns typed", () => {
		const execute = vi.fn(() => true)
		const onInputDone = vi.fn()

		render(
			<DocxTableSplitDialog
				editor={{ execute } as unknown as PagedEditor}
				readOnly={false}
				inputRequest={{ type: "table.cell.split", nonce: 7 }}
				requestInput={vi.fn()}
				onInputDone={onInputDone}
			/>
		)

		fireEvent.change(screen.getByRole("textbox", { name: "Rows" }), { target: { value: "2" } })
		fireEvent.change(screen.getByRole("textbox", { name: "Columns" }), { target: { value: "70" } })
		expect(screen.getByRole("button", { name: "Split" }).hasAttribute("disabled")).toBe(true)
		fireEvent.change(screen.getByRole("textbox", { name: "Columns" }), { target: { value: "3" } })
		fireEvent.click(screen.getByRole("button", { name: "Split" }))
		expect(execute).toHaveBeenCalledWith({ type: "table.cell.split", rows: 2, cols: 3 })
		expect(onInputDone).toHaveBeenCalledWith(7)
	})
})

describe("DocxTableBorderDrag", () => {
	function drag(rtl: boolean, dx: number, zoom: number, line: Partial<DocxTableBorder> = {}) {
		border.value = { column: 1, widths: [2000, 2000, 2000], rtl, minTwips: 100, ...line }

		const execute = vi.fn()
		const onPressDone = vi.fn()
		const editor = { hitTest: vi.fn(() => ({ pos: 12, affinity: 1, page: 0, line: 3, atom: false })), select: vi.fn() }
		const press: DocxObjectPress = {
			hit: { kind: "tableBorder", story: 0, pos: 10, part: "column:1" },
			page: 0,
			x: 300,
			y: 200,
			clientX: 500,
			clientY: 300,
			pointerType: "mouse",
			pointerId: 1,
			clicks: 1,
			shiftKey: false
		}
		const container = document.createElement("div")

		document.body.append(container)
		render(
			<DocxTableBorderDrag
				editor={editor as unknown as PagedEditor}
				press={press}
				onPressDone={onPressDone}
				container={container}
				zoom={zoom}
				readOnly={false}
				execute={execute}
			/>
		)

		act(() => {
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 500 + dx / 2 }))
		})
		expect(screen.getByRole("separator", { name: "New column border" })).toBeTruthy()
		act(() => {
			window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 500 + dx }))
		})

		return { execute, onPressDone, editor }
	}

	it("widens the column by the drag in a left-to-right table, the caret first in the table", () => {
		const { execute, onPressDone, editor } = drag(false, 20, 1)

		expect(editor.hitTest).toHaveBeenCalledWith(0, 300, 200)
		expect(editor.select).toHaveBeenCalledTimes(1)
		// In the pressed border's table, wherever the text at the press is.
		expect(editor.select).toHaveBeenCalledWith(expect.objectContaining({ pos: 13, page: 0 }))
		expect(execute).toHaveBeenCalledWith({ type: "table.column.width", index: 1, twips: 2300 })
		expect(onPressDone).toHaveBeenCalledTimes(1)
		expect(screen.queryByRole("separator")).toBeNull()
	})

	it("narrows the column by a drag to the right in a right-to-left table, at the zoom's scale", () => {
		expect(drag(true, 20, 2).execute).toHaveBeenCalledWith({ type: "table.column.width", index: 1, twips: 1850 })
	})

	it.each([
		["the column", [100, 3000], 0],
		["the column", [100, 3000], 2],
		["the column after it", [3000, 100], 0],
		["the column after it", [3000, 100], 2]
	])("changes nothing for a press not dragged when %s is under the least width", (_, widths, dx) => {
		const { execute, onPressDone, editor } = drag(false, dx, 1, { column: 0, widths, minTwips: 216 })

		expect(execute).not.toHaveBeenCalled()
		expect(editor.select).not.toHaveBeenCalled()
		expect(onPressDone).toHaveBeenCalledTimes(1)
		expect(screen.queryByRole("separator")).toBeNull()
	})

	it("keeps the guide on the border until the pointer is dragged, a drag back a drag still", () => {
		border.value = { column: 0, widths: [100, 3000], rtl: false, minTwips: 216 }

		const execute = vi.fn()
		const container = document.createElement("div")

		render(
			<DocxTableBorderDrag
				editor={{ hitTest: vi.fn(), select: vi.fn() } as unknown as PagedEditor}
				press={{
					hit: { kind: "tableBorder", story: 0, pos: 10, part: "column:0" },
					page: 0,
					x: 300,
					y: 200,
					clientX: 500,
					clientY: 300,
					pointerType: "mouse",
					pointerId: 1,
					clicks: 1,
					shiftKey: false
				}}
				onPressDone={vi.fn()}
				container={container}
				zoom={1}
				readOnly={false}
				execute={execute}
			/>
		)

		const guideLeft = (): string => screen.getByRole("separator", { name: "New column border" }).style.left
		const pointer = (type: string, clientX: number): void => {
			act(() => {
				window.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX }))
			})
		}

		pointer("pointermove", 502)
		expect(guideLeft()).toBe("500px")
		pointer("pointermove", 520)
		expect(guideLeft()).toBe("520px")
		pointer("pointermove", 501)
		pointer("pointerup", 501)
		expect(execute).toHaveBeenCalledWith({ type: "table.column.width", index: 0, twips: 216 })
	})

	// The container's box is read at each pointer event, not kept from the first read on the same element.
	it("places the guide from where the container is at each pointer move", () => {
		border.value = { column: 1, widths: [2000, 2000, 2000], rtl: false, minTwips: 100 }

		const container = document.createElement("div")
		let left = 100

		vi.spyOn(container, "getBoundingClientRect").mockImplementation(() => new DOMRect(left, 0, 800, 600))
		document.body.append(container)
		render(
			<DocxTableBorderDrag
				editor={{ hitTest: vi.fn(), select: vi.fn() } as unknown as PagedEditor}
				press={{
					hit: { kind: "tableBorder", story: 0, pos: 10, part: "column:1" },
					page: 0,
					x: 300,
					y: 200,
					clientX: 500,
					clientY: 300,
					pointerType: "mouse",
					pointerId: 1,
					clicks: 1,
					shiftKey: false
				}}
				onPressDone={vi.fn()}
				container={container}
				zoom={1}
				readOnly={false}
				execute={vi.fn()}
			/>
		)

		const guide = (): HTMLElement => screen.getByRole("separator", { name: "New column border" })

		expect(guide().style.left).toBe("400px")

		left = 40
		act(() => {
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 510 }))
		})

		expect(guide().style.left).toBe("470px")
		container.remove()
	})

	it("changes nothing for a press that is no draggable border, or a drag Esc cancels", () => {
		const execute = vi.fn()
		const onPressDone = vi.fn()

		render(
			<DocxTableBorderDrag
				editor={fakeInstance<PagedEditor>()}
				press={{
					hit: { kind: "tableBorder", story: 0, pos: 10 },
					page: 0,
					x: 0,
					y: 0,
					clientX: 0,
					clientY: 0,
					pointerType: "mouse",
					pointerId: 1,
					clicks: 1,
					shiftKey: false
				}}
				onPressDone={onPressDone}
				container={null}
				zoom={1}
				readOnly={false}
				execute={execute}
			/>
		)
		expect(onPressDone).toHaveBeenCalledTimes(1)
		cleanup()

		border.value = { column: 0, widths: [2000, 2000], rtl: false, minTwips: 100 }

		const cancelled = vi.fn()
		const container = document.createElement("div")

		render(
			<DocxTableBorderDrag
				editor={fakeInstance<PagedEditor>()}
				press={{
					hit: { kind: "tableBorder", story: 0, pos: 10 },
					page: 0,
					x: 0,
					y: 0,
					clientX: 100,
					clientY: 0,
					pointerType: "mouse",
					pointerId: 2,
					clicks: 1,
					shiftKey: false
				}}
				onPressDone={cancelled}
				container={container}
				zoom={1}
				readOnly={false}
				execute={execute}
			/>
		)
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
			window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, clientX: 200 }))
		})
		expect(execute).not.toHaveBeenCalled()
		expect(cancelled).toHaveBeenCalledTimes(1)
	})
})

describe("the table dialogs' shared parts", () => {
	it("keeps a rows × columns dialog to Word's table limits", async () => {
		const { DocxRowsColumnsDialog } = await import("@/features/preview/components/docxFields")
		const { TABLE_LIMITS } = await import("@/features/preview/components/docxEditor.logic")
		const onSubmit = vi.fn(() => true)

		render(
			<DocxRowsColumnsDialog
				title="Size"
				description="Rows and columns"
				submitLabel="Go"
				initial={{ rows: 2, cols: 2 }}
				onSubmit={onSubmit}
				onClose={vi.fn()}
			/>
		)
		fireEvent.change(screen.getByRole("textbox", { name: "Columns" }), { target: { value: String(TABLE_LIMITS.columns + 1) } })
		expect(screen.getByRole("button", { name: "Go" }).hasAttribute("disabled")).toBe(true)
		fireEvent.change(screen.getByRole("textbox", { name: "Columns" }), { target: { value: String(TABLE_LIMITS.columns) } })
		fireEvent.change(screen.getByRole("textbox", { name: "Rows" }), { target: { value: String(TABLE_LIMITS.rows) } })
		fireEvent.click(screen.getByRole("button", { name: "Go" }))
		expect(onSubmit).toHaveBeenCalledWith({ rows: 32_767, cols: 63 })
	})
})

describe("DocxTableBorderDrag while rendering", () => {
	it("tells a press on no draggable border done after rendering, never while its parent renders", async () => {
		const { useState } = await import("react")
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
		const press: DocxObjectPress = {
			hit: { kind: "tableBorder", story: 0, pos: 10 },
			page: 0,
			x: 0,
			y: 0,
			clientX: 0,
			clientY: 0,
			pointerType: "mouse",
			pointerId: 1,
			clicks: 1,
			shiftKey: false
		}

		function Host() {
			const [current, setCurrent] = useState<DocxObjectPress | null>(press)

			return (
				<>
					<output>{current === null ? "done" : "pressed"}</output>
					<DocxTableBorderDrag
						editor={fakeInstance<PagedEditor>()}
						press={current}
						onPressDone={() => {
							setCurrent(null)
						}}
						container={null}
						zoom={1}
						readOnly={false}
						execute={vi.fn()}
					/>
				</>
			)
		}

		render(<Host />)
		expect(await screen.findByText("done")).toBeTruthy()
		expect(errors.mock.calls.flat().join(" ")).not.toMatch(/Cannot update a component/)
	})
})
