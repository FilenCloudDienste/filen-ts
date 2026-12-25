// @vitest-environment happy-dom
import { act, useSyncExternalStore } from "react"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../core/sheet/protocol"
import { SheetGrid, type SheetGridModel } from "../react/sheet/index"
import type { SheetKeyBindings, SheetShortcut } from "../react/sheet/keys"
import {
	type MountedGrid,
	key,
	mountGrid,
	pointer,
	recorded,
	registerSheetGridDom,
	settleGrid,
	unmountGrids
} from "./sheetGridDomFixtures.dom"
import { sheetBody } from "./sheetKeysFixtures"
import { buildFixture, firstTile, tileEntry } from "./sheetSessionFixtures"
import { STYLES } from "./xlsxWriteFixtures"

// The grid's keyboard shortcuts on the in-thread host: fills, selections, entries, formats, sheets and the ones it
// hands the app.

registerSheetGridDom()

interface Mounted extends MountedGrid {
	readonly shortcuts: SheetShortcut[]
}

// Column A: 1, 2, 3, then blank, then 10; B1 "x". Two sheets.
const BOOK = {
	sheets: [
		{ name: "One", body: sheetBody([[1, "x"], [2], [3], [], [10]]) },
		{ name: "Two", body: sheetBody([["two"]]) }
	]
}

async function mount(
	fixture: Parameters<typeof buildFixture>[0] | string = BOOK,
	options: {
		readonly mac?: boolean
		readonly take?: readonly SheetShortcut[]
		readonly bindings?: SheetKeyBindings
		readonly onTake?: () => void
	} = {}
): Promise<Mounted> {
	const csv = typeof fixture === "string"
	const shortcuts: SheetShortcut[] = []
	const mounted = await mountGrid({
		bytes: csv ? new TextEncoder().encode(fixture) : buildFixture(fixture),
		kind: csv ? "csv" : "xlsx",
		forwardEvents: true,
		props: {
			mac: options.mac ?? false,
			...(options.bindings !== undefined && { bindings: options.bindings }),
			onShortcut: shortcut => {
				shortcuts.push(shortcut)

				if (options.take?.includes(shortcut) !== true) return false

				options.onTake?.()

				return true
			}
		}
	})

	return { ...mounted, shortcuts }
}

async function text(model: SheetGridModel, row: number, col: number, sheet = 0): Promise<string | undefined> {
	return tileEntry(await firstTile(model.session, sheet), row, col)?.text
}

describe("grid shortcuts", () => {
	it("fills down with Ctrl+D, and a one-row selection takes the row above", async () => {
		const { model, scroller } = await mount()

		act(() =>
			model.select({
				active: { row: 0, col: 0 },
				anchor: { row: 0, col: 0 },
				focus: { row: 2, col: 1 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 1 }]
			})
		)
		expect(key(scroller, { key: "d", code: "KeyD", ctrlKey: true }).defaultPrevented).toBe(true)
		await settleGrid()

		expect(await text(model, 2, 0)).toBe("1")
		expect(await text(model, 2, 1)).toBe("x")

		act(() =>
			model.select({
				active: { row: 4, col: 1 },
				anchor: { row: 4, col: 1 },
				focus: { row: 4, col: 1 },
				ranges: [{ startRow: 4, startCol: 1, endRow: 4, endCol: 1 }]
			})
		)
		key(scroller, { key: "d", code: "KeyD", ctrlKey: true })
		await settleGrid()

		// B4 is blank: B5 takes it, empty.
		expect(await text(model, 4, 1)).toBeUndefined()
	})

	it("fills right with Command+R on a Mac", async () => {
		const { model, scroller } = await mount(BOOK, { mac: true })

		act(() =>
			model.select({
				active: { row: 1, col: 0 },
				anchor: { row: 1, col: 0 },
				focus: { row: 1, col: 2 },
				ranges: [{ startRow: 1, startCol: 0, endRow: 1, endCol: 2 }]
			})
		)
		key(scroller, { key: "r", code: "KeyR", metaKey: true })
		await settleGrid()

		expect(await text(model, 1, 2)).toBe("2")
	})

	it("jumps to the data region's edge with Ctrl+arrow and extends there with Shift", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "ArrowDown", code: "ArrowDown", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 0 })

		key(scroller, { key: "ArrowDown", code: "ArrowDown", ctrlKey: true, shiftKey: true })
		await settleGrid()
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 2, startCol: 0, endRow: 4, endCol: 0 }])
	})

	// The page's own keys listen on the document (an audio player's Ctrl+Shift+Arrow skip): a move is the grid's alone.
	it("keeps a move's key from the page around the grid", async () => {
		const { scroller } = await mount()
		const page = vi.fn()

		document.addEventListener("keydown", page)
		key(scroller, { key: "ArrowRight", code: "ArrowRight", ctrlKey: true, shiftKey: true })
		document.removeEventListener("keydown", page)

		expect(page).not.toHaveBeenCalled()
	})

	// Safari sends an input method's confirming Enter with keyCode 229: an entry for the composition, never a move.
	it("opens an entry for an input method's key that reads as a shortcut, and runs none", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "Enter", code: "Enter", keyCode: 229 })
		await settleGrid()

		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
		expect(document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor")?.value).toBe("")
	})

	it("selects the data region with Ctrl+A, then the whole sheet", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "a", code: "KeyA", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: 1 }])

		key(scroller, { key: "a", code: "KeyA", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().selection.ranges).toEqual([
			{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }
		])
	})

	it("selects whole columns with Ctrl+Space and whole rows with Shift+Space", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: " ", code: "Space", ctrlKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 0 }])

		key(scroller, { key: " ", code: "Space", shiftKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual([
			{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }
		])
	})

	it("starts an entry with today's date (Ctrl+;) and fills a selection with an entry (Ctrl+Enter)", async () => {
		const { model, scroller } = await mount()

		act(() =>
			model.select({
				active: { row: 6, col: 0 },
				anchor: { row: 6, col: 0 },
				focus: { row: 7, col: 1 },
				ranges: [{ startRow: 6, startCol: 0, endRow: 7, endCol: 1 }]
			})
		)
		key(scroller, { key: ";", code: "Semicolon", ctrlKey: true })

		expect(model.getSnapshot().editing?.text).toMatch(/^\d{4}-\d{2}-\d{2}$/)

		const editor = document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

		act(() => model.setEditText("=A1*2"))
		key(editor, { key: "Enter", ctrlKey: true })
		await settleGrid()

		const tile = await firstTile(model.session, 0)

		expect(tileEntry(tile, 6, 0)?.input).toBe("=A1*2")
		expect(tileEntry(tile, 7, 1)?.input).toBe("=B2*2")
		expect(model.getSnapshot().editing).toBeNull()
	})

	it("keeps a malformed formula entered with Ctrl+Enter open over the cells selected, and fills them once mended", async () => {
		const { model, scroller } = await mount()
		const refused = vi.fn()

		model.setRefusalHandler(refused)

		for (const endRow of [10, 12]) {
			const selection = {
				active: { row: 10, col: 0 },
				anchor: { row: 10, col: 0 },
				focus: { row: endRow, col: 0 },
				ranges: [{ startRow: 10, startCol: 0, endRow, endCol: 0 }]
			}
			const editor = () => document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

			act(() => model.select(selection))
			key(scroller, { key: "=", code: "Equal" })
			act(() => model.setEditText("=SUM(B1:B3*"))
			key(editor(), { key: "Enter", ctrlKey: true })
			await settleGrid()

			expect(model.getSnapshot()).toMatchObject({ selection, editing: { text: "=SUM(B1:B3*", invalid: true } })
			expect(refused).not.toHaveBeenCalled()

			act(() => model.setEditText("=A1*2"))
			key(editor(), { key: "Enter", ctrlKey: true })
			await settleGrid()

			const tile = await firstTile(model.session, 0)

			expect(model.getSnapshot().editing).toBeNull()
			expect(tileEntry(tile, 10, 0)?.input).toBe("=A1*2")
			expect(tileEntry(tile, endRow, 0)?.input).toBe(`=A${String(endRow - 9)}*2`)
		}
	})

	it("cycles the reference at the caret through absolute and relative with F4 while a formula is typed", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "F2", code: "F2" })

		const editor = document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

		act(() => model.setEditText("=SUM(B1:C2)"))
		editor.setSelectionRange(9, 9)

		const first = key(editor, { key: "F4", code: "F4" })

		expect(first.defaultPrevented).toBe(true)
		expect(model.getSnapshot().editing?.text).toBe("=SUM($B$1:$C$2)")
		expect(editor.selectionEnd).toBe(14)

		key(editor, { key: "F4", code: "F4" })
		expect(model.getSnapshot().editing?.text).toBe("=SUM(B$1:C$2)")
		// Typed text is no reference: nothing changes, and no command repeats.
		act(() => model.setEditText("hello"))
		key(editor, { key: "F4", code: "F4" })
		await settleGrid()
		expect(model.getSnapshot().editing?.text).toBe("hello")
	})

	it("applies a format with Ctrl+B and repeats it elsewhere with F4", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "b", code: "KeyB", ctrlKey: true })
		await settleGrid()

		const bold = (row: number, col: number): boolean => {
			const found = model.entry(0, row, col)

			return found !== null && model.style(found.tile.styles[found.entry] ?? 0).bold === true
		}

		expect(bold(0, 0)).toBe(true)

		key(scroller, { key: "ArrowDown", code: "ArrowDown" })
		key(scroller, { key: "F4", code: "F4" })
		await settleGrid()

		expect(bold(1, 0)).toBe(true)

		key(scroller, { key: "$", code: "Digit4", ctrlKey: true, shiftKey: true })
		await settleGrid()

		expect(await text(model, 1, 0)).toBe("$2.00 ")
	})

	it("repeats a merge with F4 without the consent to lose values given for the first one", async () => {
		const { model, scroller } = await mount()
		const refused: unknown[] = []

		model.setRefusalHandler((refusal, command) => refused.push([refusal.reason, command]))

		// A3:B3 merged once the user agreed that values outside A3 go.
		const merged = await model.command({
			type: "merge.cells",
			sheet: 0,
			ranges: [{ startRow: 2, startCol: 0, endRow: 2, endCol: 1 }],
			mode: "merge",
			discard: true
		})

		expect(merged.ok).toBe(true)

		model.select({
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 1 }],
			active: { row: 0, col: 0 },
			anchor: { row: 0, col: 0 },
			focus: { row: 0, col: 1 }
		})
		key(scroller, { key: "F4", code: "F4" })
		await settleGrid()

		// B1's "x" stays, and the app hears the merge it must ask about.
		expect(await text(model, 0, 1)).toBe("x")
		expect(refused).toEqual([
			[
				"mergeLosesValues",
				{ type: "merge.cells", sheet: 0, ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 1 }], mode: "merge" }
			]
		])
	})

	it("goes to the next sheet with Ctrl+Page Down and back with Ctrl+Page Up", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "PageDown", code: "PageDown", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().sheet).toBe(1)

		key(scroller, { key: "PageUp", code: "PageUp", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().sheet).toBe(0)
	})

	it("goes to the next sheet with Ctrl+Alt+Page Down and back with Ctrl+Alt+Page Up, as Excel for the web in Chrome", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "PageDown", code: "PageDown", ctrlKey: true, altKey: true })
		await settleGrid()
		expect(model.getSnapshot().sheet).toBe(1)

		key(scroller, { key: "PageUp", code: "PageUp", ctrlKey: true, altKey: true })
		await settleGrid()
		expect(model.getSnapshot().sheet).toBe(0)
	})

	it("takes Ctrl+Minus and Ctrl+Shift+Plus on cells from the page, handing them to the app", async () => {
		const { scroller, shortcuts } = await mount()
		const minus = key(scroller, { key: "-", code: "Minus", ctrlKey: true })
		const plus = key(scroller, { key: "+", code: "Equal", ctrlKey: true, shiftKey: true })

		// Not the browser's zoom.
		expect([minus.defaultPrevented, plus.defaultPrevented]).toEqual([true, true])
		expect(shortcuts).toEqual(["deleteCells", "insertCells"])
	})

	it("reads Ctrl+Z by the key's position on a layout that types no Latin letter there", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "b", code: "KeyB", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().state.canUndo).toBe(true)

		// Russian: "я" sits on QWERTY's "z".
		const undo = key(scroller, { key: "я", code: "KeyZ", ctrlKey: true })

		await settleGrid()
		expect(undo.defaultPrevented).toBe(true)
		expect(model.getSnapshot().state.canUndo).toBe(false)
	})

	it("inserts and deletes whole rows with Ctrl+Shift+Plus and Ctrl+Minus", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: " ", code: "Space", shiftKey: true })
		key(scroller, { key: "+", code: "Equal", ctrlKey: true, shiftKey: true })
		await settleGrid()
		expect(await text(model, 1, 0)).toBe("1")

		key(scroller, { key: "-", code: "Minus", ctrlKey: true })
		await settleGrid()
		expect(await text(model, 0, 0)).toBe("1")
	})

	it("deletes every selected run of whole rows with Ctrl+Minus, undone in one step", async () => {
		const { model, scroller } = await mount()
		const row = (at: number) => ({ startRow: at, startCol: 0, endRow: at, endCol: SHEET_MAX_COLS - 1 })

		act(() =>
			model.select({
				active: { row: 2, col: 0 },
				anchor: { row: 2, col: 0 },
				focus: { row: 2, col: SHEET_MAX_COLS - 1 },
				ranges: [row(0), row(2)]
			})
		)
		key(scroller, { key: "-", code: "Minus", ctrlKey: true })
		await settleGrid()
		expect([await text(model, 0, 0), await text(model, 2, 0)]).toEqual(["2", "10"])

		key(scroller, { key: "z", code: "KeyZ", ctrlKey: true })
		await settleGrid()
		expect([await text(model, 0, 0), await text(model, 2, 0), await text(model, 4, 0)]).toEqual(["1", "3", "10"])
	})

	it("refuses Ctrl+Minus on whole rows selected with whole columns, as Excel's multiple selections", async () => {
		const { model, scroller } = await mount()
		const refused: string[] = []

		model.setRefusalHandler(refusal => refused.push(`${refusal.reason}:${refusal.detail ?? ""}`))
		act(() =>
			model.select({
				active: { row: 0, col: 1 },
				anchor: { row: 0, col: 1 },
				focus: { row: SHEET_MAX_ROWS - 1, col: 1 },
				ranges: [
					{ startRow: 0, startCol: 0, endRow: 0, endCol: SHEET_MAX_COLS - 1 },
					{ startRow: 0, startCol: 1, endRow: SHEET_MAX_ROWS - 1, endCol: 1 }
				]
			})
		)
		key(scroller, { key: "-", code: "Minus", ctrlKey: true })
		await settleGrid()
		expect(refused).toEqual(["multipleSelection:mixed"])
		expect(await text(model, 0, 0)).toBe("1")
		expect(model.getSnapshot().state.canUndo).toBe(false)
	})

	it("shows formulas in their cells with Ctrl+`, and results again with a second press", async () => {
		const { model, scroller, handle } = await mount({ sheets: [{ name: "One", body: sheetBody([[2, { f: "A1*3", v: 6 }]]) }] })
		const cells = recorded(scroller.parentElement?.querySelector("canvas"))
		// What was drawn since the last look (a frame with nothing new leaves the cells as drawn).
		const drawn = (): string[] => {
			act(() => handle.renderer.paint())

			const texts = cells.texts()

			cells.reset()

			return texts
		}

		expect(drawn()).toContain("6")

		key(scroller, { key: "`", code: "Backquote", ctrlKey: true })
		expect(model.getSnapshot().showFormulas).toBe(true)
		expect(drawn()).toContain("=A1*3")

		key(scroller, { key: "`", code: "Backquote", ctrlKey: true })
		expect(model.getSnapshot().showFormulas).toBe(false)
		expect(drawn()).toContain("6")
	})

	it("hands the app its shortcuts, and leaves the key's default when the app does not take one", async () => {
		const taken = await mount(BOOK, { take: ["find"] })

		expect(key(taken.scroller, { key: "f", code: "KeyF", ctrlKey: true }).defaultPrevented).toBe(true)
		expect(taken.shortcuts).toContain("find")

		const left = await mount(BOOK)

		expect(key(left.scroller, { key: "s", code: "KeyS", ctrlKey: true }).defaultPrevented).toBe(false)
		expect(left.shortcuts).toContain("save")
	})

	it("acts on the keys a user bound, and no more on the ones moved away", async () => {
		const { model, scroller, shortcuts } = await mount(BOOK, {
			bindings: { fillDown: "", bold: "mod+alt+b", save: "mod+e" },
			take: ["save"]
		})

		act(() =>
			model.select({
				active: { row: 0, col: 0 },
				anchor: { row: 0, col: 0 },
				focus: { row: 1, col: 0 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 }]
			})
		)
		key(scroller, { key: "d", code: "KeyD", ctrlKey: true })
		await settleGrid()
		expect(await text(model, 1, 0)).toBe("2")

		const bold = key(scroller, { key: "b", code: "KeyB", ctrlKey: true, altKey: true })

		await settleGrid()
		expect(bold.defaultPrevented).toBe(true)
		expect(model.getSnapshot().state.canUndo).toBe(true)
		expect(key(scroller, { key: "e", code: "KeyE", ctrlKey: true }).defaultPrevented).toBe(true)
		expect(shortcuts).toEqual(["bold", "save"])
	})

	it("hands the app its save from an entry being typed, on the default key and on a rebound one", async () => {
		for (const bindings of [undefined, { save: "mod+shift+e" }]) {
			const { scroller, shortcuts } = await mount(BOOK, { take: ["save"], ...(bindings !== undefined && { bindings }) })

			key(scroller, { key: "F2", code: "F2" })

			const editor = document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement
			const saved = key(
				editor,
				bindings === undefined
					? { key: "s", code: "KeyS", ctrlKey: true }
					: { key: "E", code: "KeyE", ctrlKey: true, shiftKey: true }
			)

			expect(saved.defaultPrevented).toBe(true)
			expect(shortcuts).toEqual(["save"])

			unmountGrids()
		}
	})

	it("leaves the save key's default in an entry when the app does not take it", async () => {
		const { scroller } = await mount(BOOK)

		key(scroller, { key: "F2", code: "F2" })

		const editor = document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

		expect(key(editor, { key: "s", code: "KeyS", ctrlKey: true }).defaultPrevented).toBe(false)
	})

	it("goes to the first cell under frozen panes with Ctrl+Home", async () => {
		const pane =
			'<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>'
		const { model, scroller } = await mount({
			sheets: [
				{
					name: "One",
					body: `${pane}${sheetBody([
						[1, 2],
						[3, 4],
						[5, 6]
					])}`
				}
			]
		})

		act(() =>
			model.select({
				active: { row: 9, col: 9 },
				anchor: { row: 9, col: 9 },
				focus: { row: 9, col: 9 },
				ranges: [{ startRow: 9, startCol: 9, endRow: 9, endCol: 9 }]
			})
		)
		key(scroller, { key: "Home", code: "Home", ctrlKey: true })

		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 1 })
	})
})

describe("a right-to-left sheet", () => {
	const RTL = '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>'

	it("shows column A at the right and hit-tests the pointer mirrored", async () => {
		const { handle, scroller } = await mount({ sheets: [{ name: "One", body: `${RTL}${sheetBody([[1, 2, 3]])}` }] })
		const rect = scroller.getBoundingClientRect()

		// Past the row header, which sits at the right edge.
		expect(handle.hit(rect.left + 800 - 34 - 10, rect.top + 30)).toEqual({ kind: "cell", row: 0, col: 0 })
	})

	it("moves left and right the way the arrows point on screen, and Tab to the next column", async () => {
		const { model, scroller } = await mount({ sheets: [{ name: "One", body: `${RTL}${sheetBody([[1, 2, 3, null, 5]])}` }] })

		key(scroller, { key: "ArrowLeft", code: "ArrowLeft" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 1 })

		key(scroller, { key: "ArrowRight", code: "ArrowRight" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })

		key(scroller, { key: "Tab", code: "Tab" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 1 })

		// Ctrl+Left goes on screen to the left: the end of the data in the next columns.
		key(scroller, { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 2 })

		key(scroller, { key: "ArrowRight", code: "ArrowRight", ctrlKey: true })
		await settleGrid()
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
	})
})

describe("selection on a protected sheet", () => {
	// xf 2 unlocks its cells; the default format locks them.
	const styles = STYLES.replace('<cellXfs count="2">', '<cellXfs count="3">').replace(
		"</cellXfs>",
		'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyProtection="1"><protection locked="0"/></xf></cellXfs>'
	)
	const body = (protection: string): string =>
		'<sheetData><row r="1"><c r="A1" s="2"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1" s="2"><v>3</v></c></row></sheetData>' +
		protection

	it("passes over locked cells when they may not be selected, and takes no click on one", async () => {
		const { model, scroller, handle } = await mount({
			sheets: [{ name: "One", body: body('<sheetProtection sheet="1" selectLockedCells="1"/>') }],
			styles
		})

		key(scroller, { key: "ArrowRight", code: "ArrowRight" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 2 })

		act(() => handle.goTo({ row: 0, col: 1 }))
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 2 })

		key(scroller, { key: "ArrowLeft", code: "ArrowLeft" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
	})

	it("selects nothing anew when no cell may be selected", async () => {
		const { model, scroller } = await mount({
			sheets: [{ name: "One", body: body('<sheetProtection sheet="1" selectLockedCells="1" selectUnlockedCells="1"/>') }],
			styles
		})
		const before = model.getSnapshot().selection

		key(scroller, { key: "ArrowRight", code: "ArrowRight" })
		expect(model.getSnapshot().selection).toBe(before)
	})

	const LOCKED = '<sheetProtection sheet="1" selectLockedCells="1"/>'

	function center({ handle }: Mounted, row: number, col: number): { clientX: number; clientY: number } {
		const box = handle.cellRect({ row, col })

		if (box === null) throw new Error("off screen")

		return { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
	}

	it("neither drags nor edits from a press on a cell that may not be selected", async () => {
		const mounted = await mount({ sheets: [{ name: "One", body: body(LOCKED) }], styles })
		const { model, scroller, handle } = mounted
		const before = model.getSnapshot().selection
		const view = handle.renderer.currentView()

		pointer(scroller, "pointerdown", center(mounted, 3, 3))
		pointer(scroller, "pointermove", { ...center(mounted, 4, 4), buttons: 1 })
		pointer(scroller, "pointerup", center(mounted, 4, 4))
		expect(model.getSnapshot().selection).toBe(before)

		// The header of a column whose first cell on screen is locked.
		pointer(scroller, "pointerdown", { clientX: center(mounted, 0, 1).clientX, clientY: (view?.rows.header ?? 0) / 2 })
		pointer(scroller, "pointermove", { ...center(mounted, 0, 3), buttons: 1 })
		pointer(scroller, "pointerup", center(mounted, 0, 3))
		expect(model.getSnapshot().selection).toBe(before)

		act(() => {
			scroller.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ...center(mounted, 0, 1) }))
		})
		expect(model.getSnapshot().editing).toBeNull()

		for (const pointerId of [7, 8]) {
			pointer(scroller, "pointerdown", { ...center(mounted, 0, 1), pointerType: "touch", pointerId })
			pointer(scroller, "pointerup", { ...center(mounted, 0, 1), pointerType: "touch", pointerId })
		}

		expect(model.getSnapshot().editing).toBeNull()
		expect(model.getSnapshot().selection).toBe(before)
	})

	it("passes over locked cells from an entry too: Tab, Shift+Tab, Enter and an arrow, staying put with none that way", async () => {
		const editor = (): HTMLTextAreaElement => document.querySelector("textarea.fo-sheet-editor") as HTMLTextAreaElement
		const rows =
			'<sheetData><row r="1"><c r="A1" s="2"/><c r="B1"/><c r="C1" s="2"/></row><row r="2"><c r="A2"/></row><row r="3"><c r="A3" s="2"/></row></sheetData>'
		const { model, scroller } = await mount({ sheets: [{ name: "One", body: rows + LOCKED }], styles })
		const type = (init: KeyboardEventInit): unknown => {
			key(scroller, { key: "7", code: "Digit7" })
			expect(model.getSnapshot().editing?.text).toBe("7")
			key(editor(), init)

			return model.getSnapshot().selection.active
		}

		expect(type({ key: "Tab", code: "Tab" })).toEqual({ row: 0, col: 2 })
		// Enter after the run of Tabs: down from where it began.
		expect(type({ key: "Enter", code: "Enter" })).toEqual({ row: 2, col: 0 })
		expect(type({ key: "ArrowUp", code: "ArrowUp" })).toEqual({ row: 0, col: 0 })
		expect(type({ key: "ArrowRight", code: "ArrowRight" })).toEqual({ row: 0, col: 2 })
		expect(type({ key: "Tab", code: "Tab", shiftKey: true })).toEqual({ row: 0, col: 0 })
		expect(type({ key: "ArrowLeft", code: "ArrowLeft" })).toEqual({ row: 0, col: 0 })
		expect(model.getSnapshot().editing).toBeNull()
		await settleGrid()
	})

	// Column B and row 5 unlocked, row 7 (locked) crossing column B; links on the blank cells B9 and C9.
	const blank = (protection: string): string =>
		'<cols><col min="2" max="2" width="9" style="2"/></cols>' +
		'<sheetData><row r="1"><c r="A1" s="2"><v>1</v></c><c r="B1" s="2"><v>2</v></c><c r="C1"><v>3</v></c></row>' +
		'<row r="5" s="2" customFormat="1"/><row r="7" s="1" customFormat="1"/></sheetData>' +
		protection +
		'<hyperlinks><hyperlink ref="B9" location="A1"/><hyperlink ref="C9" location="A1"/></hyperlinks>'

	it("selects the blank cells an unlocked row or column gives their format, and no other blank ones", async () => {
		const { model, scroller, handle } = await mount({
			sheets: [{ name: "One", body: blank('<sheetProtection sheet="1" selectLockedCells="1"/>') }],
			styles
		})
		const goTo = (row: number, col: number): boolean => {
			act(() => handle.goTo({ row, col }))

			const { active } = model.getSnapshot().selection

			return active.row === row && active.col === col
		}

		expect(goTo(0, 1)).toBe(true)
		key(scroller, { key: "ArrowDown", code: "ArrowDown" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 1 })
		expect(goTo(4, 3)).toBe(true)
		expect(goTo(6, 1)).toBe(false)
		expect(goTo(2, 3)).toBe(false)
		expect(goTo(8, 1)).toBe(true)
		expect(goTo(8, 2)).toBe(false)
	})

	it("refuses an entry in a blank locked cell before it starts, and takes one in a blank unlocked cell", async () => {
		const { model, handle } = await mount({
			sheets: [{ name: "One", body: blank('<sheetProtection sheet="1"/>') }],
			styles
		})
		const starts = (row: number, col: number): boolean => {
			let started = false

			act(() => handle.goTo({ row, col }))
			act(() => {
				started = model.startEditing("x", "enter")
				model.cancelEditing()
			})

			return started
		}

		expect(starts(2, 3)).toBe(false)
		expect(starts(2, 1)).toBe(true)
		expect(starts(8, 2)).toBe(false)
		expect(starts(8, 1)).toBe(true)
	})

	it("selects as ever when the protection allows it", async () => {
		const { model, scroller } = await mount({
			sheets: [{ name: "One", body: body('<sheetProtection sheet="1"/>') }],
			styles
		})

		key(scroller, { key: "ArrowRight", code: "ArrowRight" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 1 })
	})
})

// Excel: after Tab through a row of entries, Enter goes to the start of the next row (support.microsoft.com, "Enter
// data manually in worksheet cells").
describe("Enter after a run of Tabs", () => {
	const editor = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

	it("goes to the next row in the column the entries began in", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "a", code: "KeyA" })
		key(editor(), { key: "Tab", code: "Tab" })
		key(scroller, { key: "b", code: "KeyB" })
		key(editor(), { key: "Tab", code: "Tab" })
		key(scroller, { key: "c", code: "KeyC" })
		key(editor(), { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 0 })

		// The run ended: Enter goes on down the column.
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 0 })
		await settleGrid()
	})

	it("goes back to where Tab moves without entries began", async () => {
		const { model, scroller, handle } = await mount()

		act(() => handle.goTo({ row: 0, col: 3 }))
		key(scroller, { key: "Tab", code: "Tab" })
		key(scroller, { key: "Tab", code: "Tab" })
		key(scroller, { key: "Tab", code: "Tab", shiftKey: true })
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 3 })
	})

	it("goes down the current column once another move ends the run", async () => {
		const { model, scroller } = await mount()

		key(scroller, { key: "Tab", code: "Tab" })
		key(scroller, { key: "ArrowRight", code: "ArrowRight" })
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 2 })

		key(scroller, { key: "Tab", code: "Tab" })
		key(scroller, { key: "ArrowUp", code: "ArrowUp" })
		key(scroller, { key: "ArrowDown", code: "ArrowDown" })
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 3 })
	})

	it("lands on a merge's first cell when the column it began in is merged on the next row", async () => {
		const { model, scroller, handle } = await mount({
			sheets: [{ name: "One", body: `${sheetBody([[1, 2, 3]])}<mergeCells count="1"><mergeCell ref="A2:B2"/></mergeCells>` }]
		})

		act(() => handle.goTo({ row: 0, col: 1 }))
		key(scroller, { key: "Tab", code: "Tab" })
		key(scroller, { key: "Tab", code: "Tab" })
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 0 })
	})
})

describe("Enter and Tab with several cells selected", () => {
	const editor = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

	function type(scroller: HTMLElement, typed: string, end: "Enter" | "Tab"): void {
		key(scroller, { key: typed })
		key(editor(), { key: end, code: end })
	}

	it("types past hidden rows, whose cells keep what they hold", async () => {
		const body = sheetBody([[10], [20], [30], [40], [50]]).replaceAll(/<row r="([34])"/g, '<row r="$1" hidden="1"')
		const { model, scroller } = await mount({ sheets: [{ name: "One", body }] })

		act(() =>
			model.select({
				active: { row: 1, col: 0 },
				anchor: { row: 1, col: 0 },
				focus: { row: 4, col: 0 },
				ranges: [{ startRow: 1, startCol: 0, endRow: 4, endCol: 0 }]
			})
		)
		type(scroller, "7", "Enter")
		type(scroller, "8", "Enter")
		await settleGrid()

		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 0 })
		expect(await Promise.all([1, 2, 3, 4].map(row => text(model, row, 0)))).toEqual(["7", "30", "40", "8"])
	})

	it("goes on from an active cell in an earlier range, asking for no cell outside the sheet", async () => {
		const { model, session, scroller } = await mount()
		const tiles = vi.spyOn(session, "tiles")

		act(() =>
			model.select({
				active: { row: 0, col: 0 },
				anchor: { row: 2, col: 0 },
				focus: { row: 9, col: 2 },
				ranges: [
					{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
					{ startRow: 2, startCol: 0, endRow: 9, endCol: 2 }
				]
			})
		)
		key(scroller, { key: "Tab", code: "Tab" })
		await settleGrid()

		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 0 })
		expect(tiles.mock.calls.length).toBeLessThan(3)
	})

	it("leaves a merge selected as the file opens", async () => {
		const views = '<sheetViews><sheetView workbookViewId="0"><selection activeCell="A1" sqref="A1:C1"/></sheetView></sheetViews>'
		const merged = `${sheetBody([["Title"], [2]])}<mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>`
		const { model, scroller } = await mount({ sheets: [{ name: "One", body: `${views}${merged}` }] })

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }])
		type(scroller, "x", "Tab")
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 3 })
		// Back below the merge, where the entries began.
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 0 })
		await settleGrid()
	})

	it("leaves cells merged while selected, the entry in the merge's first cell", async () => {
		// Selected forwards, and backwards: the active cell is then one the merge covers.
		for (const active of [0, 2]) {
			const { model, scroller } = await mount({ sheets: [{ name: "One", body: sheetBody([["Title"], [2]]) }] })
			const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 2 }

			act(() =>
				model.select({
					active: { row: 0, col: active },
					anchor: { row: 0, col: active },
					focus: { row: 0, col: 2 - active },
					ranges: [range]
				})
			)
			await act(async () => {
				await model.command({ type: "merge.cells", sheet: 0, ranges: [range], mode: "center" })
			})
			await settleGrid()

			expect(model.getSnapshot().active.input).toBe("Title")
			type(scroller, "a", "Enter")
			expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 0 })
			type(scroller, "b", "Enter")
			await settleGrid()

			expect([await text(model, 0, 0), await text(model, 1, 0), await text(model, 0, 2)]).toEqual(["a", "b", ""])
			unmountGrids()
		}
	})
})

describe("Shift and an arrow on whole rows and columns", () => {
	it("extends them whole, the view staying on the cells", async () => {
		const { model, handle, scroller } = await mount()
		const ranges = (): readonly SheetRange[] => model.getSnapshot().selection.ranges
		const scrolled = (): (number | undefined)[] => {
			const view = handle.renderer.currentView()

			return [view?.rows.scroll, view?.cols.scroll]
		}
		const drawn = model.axes(0)?.cols.count

		key(scroller, { key: " ", code: "Space", shiftKey: true })
		key(scroller, { key: "ArrowDown", code: "ArrowDown", shiftKey: true })
		expect(ranges()).toEqual([{ startRow: 0, startCol: 0, endRow: 1, endCol: SHEET_MAX_COLS - 1 }])
		key(scroller, { key: "PageDown", code: "PageDown", shiftKey: true })
		expect(ranges()[0]?.endCol).toBe(SHEET_MAX_COLS - 1)
		expect(ranges()[0]?.endRow).toBeGreaterThan(10)
		key(scroller, { key: "PageUp", code: "PageUp", shiftKey: true })
		expect(ranges()).toEqual([{ startRow: 0, startCol: 0, endRow: 1, endCol: SHEET_MAX_COLS - 1 }])

		// To the data region's edge, and along the rows: nowhere.
		key(scroller, { key: "ArrowDown", code: "ArrowDown", ctrlKey: true, shiftKey: true })
		await settleGrid()
		expect(ranges()).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: SHEET_MAX_COLS - 1 }])
		key(scroller, { key: "ArrowRight", code: "ArrowRight", ctrlKey: true, shiftKey: true })
		key(scroller, { key: "ArrowRight", code: "ArrowRight", shiftKey: true })
		await settleGrid()
		expect(ranges()).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: SHEET_MAX_COLS - 1 }])
		expect(scrolled()).toEqual([0, 0])
		expect(model.axes(0)?.cols.count).toBe(drawn)

		act(() => handle.goTo({ row: 0, col: 0 }))
		key(scroller, { key: " ", code: "Space", ctrlKey: true })
		key(scroller, { key: "ArrowRight", code: "ArrowRight", shiftKey: true })
		expect(ranges()).toEqual([{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 1 }])
		expect(scrolled()).toEqual([0, 0])
		expect(model.axes(0)?.rows.count).toBeLessThan(200)
	})

	it("goes back to the data with Ctrl+Shift+arrow after going past it", async () => {
		const { model, handle, scroller } = await mount({ sheets: [{ name: "One", body: sheetBody([[1, 2, 3], [4], [5]]) }] })
		const press = async (arrow: string): Promise<readonly SheetRange[]> => {
			key(scroller, { key: arrow, code: arrow, ctrlKey: true, shiftKey: true })
			await settleGrid()

			return model.getSnapshot().selection.ranges
		}
		const column = { startRow: 0, startCol: 0, endRow: 2, endCol: 0 }
		const row = { startRow: 0, startCol: 0, endRow: 0, endCol: 2 }

		expect(await press("ArrowDown")).toEqual([column])
		expect(await press("ArrowDown")).toEqual([{ ...column, endRow: SHEET_MAX_ROWS - 1 }])
		expect(await press("ArrowDown")).toEqual([{ ...column, endRow: SHEET_MAX_ROWS - 1 }])
		expect(await press("ArrowUp")).toEqual([column])

		act(() => handle.goTo({ row: 0, col: 0 }))
		expect(await press("ArrowRight")).toEqual([row])
		expect(await press("ArrowRight")).toEqual([{ ...row, endCol: SHEET_MAX_COLS - 1 }])
		expect(await press("ArrowRight")).toEqual([{ ...row, endCol: SHEET_MAX_COLS - 1 }])
		expect(await press("ArrowLeft")).toEqual([row])

		// A column selected whole is cut to its cells, the active cell staying.
		act(() => handle.goTo({ row: 0, col: 0 }))
		key(scroller, { key: " ", code: "Space", ctrlKey: true })
		expect(await press("ArrowUp")).toEqual([column])
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })

		// Grown upwards from the last row: Down goes back, Up stays.
		act(() =>
			model.select({
				active: { row: SHEET_MAX_ROWS - 1, col: 0 },
				anchor: { row: SHEET_MAX_ROWS - 1, col: 0 },
				focus: { row: 0, col: 0 },
				ranges: [{ ...column, endRow: SHEET_MAX_ROWS - 1 }]
			})
		)
		expect(await press("ArrowUp")).toEqual([{ ...column, endRow: SHEET_MAX_ROWS - 1 }])
		expect(await press("ArrowDown")).toEqual([{ ...column, startRow: 2, endRow: SHEET_MAX_ROWS - 1 }])

		// Whole rows and columns taken past the data to the whole sheet: back to it whole.
		const all = [{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }]

		const rows = { startRow: 0, startCol: 0, endRow: 2, endCol: SHEET_MAX_COLS - 1 }

		act(() => handle.goTo({ row: 0, col: 0 }))
		key(scroller, { key: " ", code: "Space", shiftKey: true })
		expect(await press("ArrowDown")).toEqual([rows])
		expect(await press("ArrowDown")).toEqual(all)
		expect(await press("ArrowDown")).toEqual(all)
		expect(await press("ArrowUp")).toEqual([rows])

		const cols = { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 2 }

		act(() => handle.goTo({ row: 0, col: 0 }))
		key(scroller, { key: " ", code: "Space", ctrlKey: true })
		expect(await press("ArrowRight")).toEqual([cols])
		expect(await press("ArrowRight")).toEqual(all)
		expect(await press("ArrowRight")).toEqual(all)
		expect(await press("ArrowLeft")).toEqual([cols])

		// A block taken past the data both ways, back one way and then the other.
		act(() => handle.goTo({ row: 0, col: 0 }))
		for (const arrow of ["ArrowDown", "ArrowDown", "ArrowRight"]) await press(arrow)
		expect(await press("ArrowRight")).toEqual(all)
		expect(await press("ArrowUp")).toEqual([rows])
		expect(await press("ArrowLeft")).toEqual([column])
	})

	it("keeps the active cell in the selection when Shift takes the range back past it", async () => {
		const { model, handle, scroller } = await mount({ sheets: [{ name: "One", body: sheetBody([[1, 2, 3], [4], [5]]) }] })
		const press = async (name: string, ctrlKey = true): Promise<readonly SheetRange[]> => {
			key(scroller, { key: name, code: name, ctrlKey, shiftKey: true })
			await settleGrid()

			return model.getSnapshot().selection.ranges
		}

		// A column selected whole from below the data: back up to it from the active cell, press after press.
		act(() => handle.goTo({ row: 9, col: 0 }))
		key(scroller, { key: " ", code: "Space", ctrlKey: true })
		expect(await press("ArrowUp")).toEqual([{ startRow: 2, startCol: 0, endRow: 9, endCol: 0 }])
		expect(await press("ArrowUp")).toEqual([{ startRow: 0, startCol: 0, endRow: 9, endCol: 0 }])
		expect(model.getSnapshot().selection.active).toEqual({ row: 9, col: 0 })

		// A row selected whole from beside it.
		act(() => handle.goTo({ row: 0, col: 5 }))
		key(scroller, { key: " ", code: "Space", shiftKey: true })
		expect(await press("ArrowLeft")).toEqual([{ startRow: 0, startCol: 2, endRow: 0, endCol: 5 }])
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 5 })

		// The whole sheet: the rows stay whole.
		act(() =>
			model.select({
				active: { row: 9, col: 0 },
				anchor: { row: 0, col: 0 },
				focus: { row: SHEET_MAX_ROWS - 1, col: SHEET_MAX_COLS - 1 },
				ranges: [{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }]
			})
		)
		expect(await press("ArrowUp")).toEqual([{ startRow: 2, startCol: 0, endRow: 9, endCol: SHEET_MAX_COLS - 1 }])

		// Tab has taken the active cell to the end of a block that Shift then makes smaller.
		act(() =>
			model.select({
				active: { row: 2, col: 2 },
				anchor: { row: 0, col: 0 },
				focus: { row: 2, col: 2 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }]
			})
		)
		expect(await press("ArrowUp", false)).toEqual([{ startRow: 1, startCol: 0, endRow: 2, endCol: 2 }])
		expect(await press("Home")).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }])

		// One in an earlier range is in the selection still.
		act(() =>
			model.select({
				active: { row: 5, col: 5 },
				anchor: { row: 0, col: 0 },
				focus: { row: 2, col: 0 },
				ranges: [
					{ startRow: 5, startCol: 5, endRow: 5, endCol: 5 },
					{ startRow: 0, startCol: 0, endRow: 2, endCol: 0 }
				]
			})
		)
		expect(await press("ArrowUp", false)).toEqual([
			{ startRow: 5, startCol: 5, endRow: 5, endCol: 5 },
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 }
		])
	})
})

describe("entries in a text file", () => {
	it("shows an entry in a row the file did not have when the active cell comes back to it", async () => {
		const { model, scroller, handle } = await mount("a,b\r\n1,2\r\n")

		act(() => handle.goTo({ row: 2, col: 0 }))
		key(scroller, { key: "x", code: "KeyX" })

		const editor = document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor") as HTMLTextAreaElement

		key(editor, { key: "Enter", code: "Enter" })
		await settleGrid()
		act(() => handle.renderer.paint())
		await settleGrid()

		act(() => handle.goTo({ row: 4, col: 0 }))
		await settleGrid()
		act(() => handle.goTo({ row: 2, col: 0 }))
		await settleGrid()
		act(() => handle.renderer.paint())
		await settleGrid()

		expect(model.getSnapshot().active).toMatchObject({ text: "x", input: "x", known: true })
	})

	it("keeps the active cell's contents while the view scrolls far from it", async () => {
		const { model, handle } = await mount("a,b\r\n1,2\r\n")

		act(() => handle.goTo({ row: 1, col: 0 }))
		await settleGrid()
		expect(model.getSnapshot().active).toMatchObject({ input: "1", known: true })

		// Scrolled a few hundred rows at a time, the view needs other tiles: the cache drops what it does not need.
		for (let step = 0; step < 60; step++) {
			act(() => {
				handle.renderer.scrollBy(0, 20_000)
				handle.renderer.paint()
			})
			await settleGrid()
		}

		expect(model.tiles.has(0)).toBe(true)
		expect(model.getSnapshot().active).toMatchObject({ input: "1", known: true })
	})
})

describe("the active cell after rows and columns move", () => {
	it("reads what the tiles show after rows and columns are inserted and deleted", async () => {
		const { model, handle } = await mount({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						["Item", "Cost"],
						["Rent", 1200],
						["Food", 300]
					])
				}
			]
		})
		const at = async (row: number, col: number): Promise<{ text: string; input: string; known: boolean }> => {
			act(() => handle.goTo({ row, col }))
			await settleGrid()
			act(() => handle.renderer.paint())
			await settleGrid()

			const found = model.entry(0, row, col)
			const painted = found === null ? "" : (found.tile.strings[found.tile.texts[found.entry] ?? -1] ?? "")
			const { text, input, known } = model.getSnapshot().active

			expect(text).toBe(painted)

			return { text, input, known }
		}
		const run = async (command: Parameters<SheetGridModel["command"]>[0]): Promise<void> => {
			await act(async () => {
				await model.command(command)
			})
			await settleGrid()
		}

		await run({ type: "axis.insert", sheet: 0, axis: "rows", at: 1, count: 1 })
		await run({ type: "axis.insert", sheet: 0, axis: "cols", at: 0, count: 1 })
		expect(await at(2, 1)).toMatchObject({ text: "Rent", known: true })
		await run({ type: "axis.delete", sheet: 0, axis: "rows", at: 1, count: 1 })
		expect(await at(1, 1)).toMatchObject({ text: "Rent", known: true })
		await run({ type: "axis.delete", sheet: 0, axis: "cols", at: 0, count: 1 })
		expect(await at(1, 0)).toMatchObject({ text: "Rent", input: "Rent", known: true })
		expect(await at(1, 1)).toMatchObject({ text: "1200", known: true })
	})
})

describe("keys pressed before a jump is answered", () => {
	const editor = (): HTMLTextAreaElement => document.querySelector("textarea.fo-sheet-editor") as HTMLTextAreaElement

	// Holds back the session's answers of a kind until let go.
	function hold(mounted: Mounted, kind: "navigate" | "dataRegion"): { readonly release: () => Promise<void> } {
		const query = mounted.model.session.query.bind(mounted.model.session)
		const waiting: (() => void)[] = []

		vi.spyOn(mounted.model.session, "query").mockImplementation(((...args: Parameters<typeof query>) => {
			const answer = query(...args)

			return args[0] === kind ? new Promise<void>(resolve => waiting.push(resolve)).then(() => answer) : answer
		}) as typeof query)

		return {
			release: async () => {
				for (const resolve of waiting.splice(0)) resolve()

				await settleGrid()
			}
		}
	}

	function press(target: Element, keys: readonly KeyboardEventInit[]): void {
		for (const init of keys) key(target, init)
	}

	const DOWN = { key: "ArrowDown", code: "ArrowDown" }
	const JUMP = { ...DOWN, ctrlKey: true }

	it("wait for it, and type into the cell it goes to as one entry", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")
		const page = vi.fn()

		document.addEventListener("keydown", page)
		press(scroller, [JUMP, DOWN])
		expect(key(scroller, { key: "9", code: "Digit9" }).defaultPrevented).toBe(true)
		press(scroller, [
			{ key: "8", code: "Digit8" },
			{ key: "7", code: "Digit7" },
			{ key: "Backspace", code: "Backspace" }
		])
		document.removeEventListener("keydown", page)

		expect(page).not.toHaveBeenCalled()
		expect(model.getSnapshot().editing).toBeNull()
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })

		await release()

		expect(model.getSnapshot().editing).toMatchObject({ row: 3, col: 0, text: "98" })
		expect(editor().value).toBe("98")
		expect(document.activeElement).toBe(editor())

		key(editor(), { key: "Escape", code: "Escape" })
		expect(await text(model, 0, 0)).toBe("1")
	})

	it("commit and go on: an entry, Enter, and a second jump from where the first went", async () => {
		const mounted = await mount({
			sheets: [{ name: "One", body: sheetBody([[1], [2], [], [4], [5], [], [7], [8]]) }]
		})
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")

		press(scroller, [JUMP, JUMP, JUMP, DOWN, { key: "x", code: "KeyX" }, { key: "Enter", code: "Enter" }])

		for (let step = 0; step < 3; step++) await release()

		// A2, A4, A5, then the row below.
		expect(await text(model, 5, 0)).toBe("x")
		expect(model.getSnapshot().selection.active).toEqual({ row: 6, col: 0 })
		expect(model.getSnapshot().editing).toBeNull()
	})

	it("act on the region Ctrl+A selects", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { release } = hold(mounted, "dataRegion")

		press(scroller, [
			{ key: "a", code: "KeyA", ctrlKey: true },
			{ key: "Delete", code: "Delete" }
		])
		await release()

		expect(await text(model, 0, 0)).toBeUndefined()
		expect(await text(model, 2, 0)).toBeUndefined()
		expect(await text(model, 4, 0)).toBe("10")
	})

	// A clipboard event as the browser sends it, and what the page's listener on the document hears of it.
	function clipboard(target: Element, type: string, data: Readonly<Record<string, string>> = {}): Event {
		const event = new Event(type, { bubbles: true, cancelable: true })

		Object.defineProperty(event, "clipboardData", { value: { getData: (kind: string) => data[kind] ?? "" } })
		act(() => {
			target.dispatchEvent(event)
		})

		return event
	}

	function page(model: SheetGridModel): { readonly heard: unknown[] } {
		const heard: unknown[] = []

		for (const type of ["copy", "cut", "paste"]) {
			const listener = (event: Event): void => {
				const data = (event as ClipboardEvent).clipboardData

				event.preventDefault()
				heard.push([
					type,
					model.getSnapshot().selection.ranges[0],
					data?.getData("text/plain") ?? "",
					data?.getData("text/html") ?? ""
				])
			}

			document.addEventListener(type, listener)
			onTestFinished(() => document.removeEventListener(type, listener))
		}

		return { heard }
	}

	it("hold back a paste, a copy and a cut, which act on the cells it goes to in their turn", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { heard } = page(model)
		const { release } = hold(mounted, "navigate")
		const below = { startRow: 3, startCol: 0, endRow: 3, endCol: 0 }

		act(() => scroller.focus())
		press(scroller, [JUMP, DOWN])
		expect(clipboard(scroller, "paste", { "text/plain": "a\tb", "text/html": "<b>a</b>" }).defaultPrevented).toBe(true)
		press(scroller, [DOWN])
		// Firefox sends it to the body.
		clipboard(document.body, "cut")
		expect(heard).toEqual([])
		await release()

		expect(heard).toEqual([
			["paste", below, "a\tb", "<b>a</b>"],
			["cut", { ...below, startRow: 4, endRow: 4 }, "", ""]
		])

		heard.length = 0
		clipboard(scroller, "copy")
		expect(heard).toEqual([["copy", { ...below, startRow: 4, endRow: 4 }, "", ""]])
	})

	it("hold back a copy of the region Ctrl+A selects", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { heard } = page(model)
		const { release } = hold(mounted, "dataRegion")

		act(() => scroller.focus())
		press(scroller, [{ key: "a", code: "KeyA", ctrlKey: true }])
		clipboard(scroller, "copy")
		await release()

		expect(heard).toEqual([["copy", { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }, "", ""]])
	})

	it("paste into the entry one of them opened", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { heard } = page(model)
		const { release } = hold(mounted, "navigate")

		act(() => scroller.focus())
		press(scroller, [JUMP, DOWN, { key: "=", code: "Equal" }])
		clipboard(scroller, "paste", { "text/plain": "A1+A2" })
		press(scroller, [{ key: "+", code: "Equal", shiftKey: true }])
		clipboard(scroller, "copy")
		await release()

		expect(heard).toEqual([])
		expect(model.getSnapshot().editing).toMatchObject({ row: 3, col: 0, text: "=A1+A2+" })
		expect(editor().value).toBe("=A1+A2+")
	})

	const CHORDS = {
		goTo: { key: "g", code: "KeyG", ctrlKey: true },
		find: { key: "f", code: "KeyF", ctrlKey: true },
		save: { key: "s", code: "KeyS", ctrlKey: true },
		nextSheet: { key: "PageDown", code: "PageDown", ctrlKey: true },
		hyperlink: { key: "k", code: "KeyK", ctrlKey: true },
		deleteCells: { key: "-", code: "Minus", ctrlKey: true },
		borderOutline: { key: "&", code: "Digit7", ctrlKey: true, shiftKey: true }
	}

	it.each(["goTo", "find"] as const)("leave %s and the text typed for the field it opens to that field", async opens => {
		const field = document.createElement("input")

		document.body.append(field)

		const mounted = await mount(BOOK, { take: [opens], onTake: () => field.focus() })
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")
		const typed: string[] = []

		field.addEventListener("keydown", event => typed.push(event.key))
		act(() => scroller.focus())

		// Each key goes to what has focus, as a browser sends it.
		for (const init of [JUMP, CHORDS[opens], { key: "B", code: "KeyB" }, { key: "5", code: "Digit5" }, { key: "Enter", code: "Enter" }])
			key(document.activeElement as Element, init)

		await release()

		expect(typed).toEqual(["B", "5", "Enter"])
		expect(document.activeElement).toBe(field)
		expect(model.getSnapshot().editing).toBeNull()
		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 0 })
		expect(await text(model, 2, 0)).toBe("3")
	})

	it("save at once, where the page hears it too, and still type into the cell it goes to", async () => {
		const mounted = await mount(BOOK, { take: ["save"] })
		const { model, scroller, shortcuts } = mounted
		const { release } = hold(mounted, "navigate")
		const heard = vi.fn()

		document.addEventListener("keydown", heard)
		press(scroller, [JUMP, DOWN, CHORDS.save, { key: "9", code: "Digit9" }])
		document.removeEventListener("keydown", heard)

		expect(shortcuts).toEqual(["save"])
		expect(heard).toHaveBeenCalledOnce()

		await release()

		expect(shortcuts).toEqual(["save"])
		expect(model.getSnapshot().editing).toMatchObject({ row: 3, col: 0, text: "9" })
	})

	it("go to the next sheet at once, where what follows is typed", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")

		press(scroller, [JUMP, CHORDS.nextSheet])
		await settleGrid()
		key(scroller, { key: "9", code: "Digit9" })
		key(editor(), { key: "Enter", code: "Enter" })
		await release()

		expect(model.getSnapshot().sheet).toBe(1)
		expect(await text(model, 0, 0, 1)).toBe("9")
		expect(await text(model, 2, 0)).toBe("3")
	})

	it.each(["hyperlink", "deleteCells"] as const)("end with %s, whose dialog takes focus later", async asks => {
		const mounted = await mount(BOOK, { take: [asks] })
		const { model, scroller, shortcuts } = mounted
		const { heard } = page(model)
		const { release } = hold(mounted, "navigate")

		act(() => scroller.focus())
		press(scroller, [JUMP, CHORDS[asks], { key: "9", code: "Digit9" }, { key: "Enter", code: "Enter" }])
		clipboard(scroller, "paste", { "text/plain": "9" })
		await release()

		expect(shortcuts).toEqual([asks])
		expect(heard).toEqual([])
		expect(model.getSnapshot().editing).toBeNull()
		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 0 })
		expect(await text(model, 2, 0)).toBe("3")
	})

	it("go on after a shortcut that changes the cells, which the app reads from what it rendered last", async () => {
		const mounted = await mount()
		const { model, root, container } = mounted
		const bordered: unknown[] = []

		function App() {
			const { selection } = useSyncExternalStore(model.subscribe, model.getSnapshot)

			return (
				<SheetGrid
					grid={model}
					label="Sheet"
					editorLabel="Cell entry"
					mac={false}
					onShortcut={shortcut => {
						bordered.push([shortcut, selection.active])

						return true
					}}
				/>
			)
		}

		await act(async () => root.render(<App />))

		const { release } = hold(mounted, "navigate")

		press(container.querySelector(".fo-sheet-scroller") as Element, [JUMP, CHORDS.borderOutline, DOWN, { key: "9", code: "Digit9" }])
		await release()

		expect(bordered).toEqual([["borderOutline", { row: 2, col: 0 }]])
		expect(model.getSnapshot().editing).toMatchObject({ row: 3, col: 0, text: "9" })
	})

	it("are dropped by Escape, the jump itself kept", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")

		press(scroller, [JUMP, { key: "9", code: "Digit9" }])
		expect(key(scroller, { key: "Escape", code: "Escape" }).defaultPrevented).toBe(true)
		await release()

		expect(model.getSnapshot().editing).toBeNull()
		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 0 })
	})

	it("are dropped with the jump by a press and by a sheet change", async () => {
		const mounted = await mount()
		const { model, scroller, handle } = mounted
		const { release } = hold(mounted, "navigate")
		const box = handle.cellRect({ row: 5, col: 1 }) as { x: number; y: number }

		press(scroller, [JUMP, { key: "9", code: "Digit9" }])
		pointer(scroller, "pointerdown", { clientX: box.x + 9, clientY: box.y + 9 })
		pointer(scroller, "pointerup", { clientX: box.x + 9, clientY: box.y + 9 })
		key(scroller, DOWN)
		expect(model.getSnapshot().selection.active).toEqual({ row: 6, col: 1 })
		await release()
		expect(model.getSnapshot().selection.active).toEqual({ row: 6, col: 1 })
		expect(model.getSnapshot().editing).toBeNull()

		press(scroller, [JUMP, { key: "9", code: "Digit9" }])
		act(() => model.setSheet(1))
		await release()
		expect(model.getSnapshot().sheet).toBe(1)
		expect(model.getSnapshot().editing).toBeNull()
	})

	it("of an input method open the entry where the active cell is, and the jump is off", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")

		press(scroller, [JUMP])
		key(scroller, { key: "Process", keyCode: 229 })
		expect(model.getSnapshot().editing).toMatchObject({ row: 0, col: 0, text: "" })
		await release()
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
	})

	it("go on from the selection a paste before the jump brings", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const { release } = hold(mounted, "navigate")
		const pasted = model.command({ type: "clipboard.paste", sheet: 0, at: { row: 4, col: 0 }, text: "7\n8" })

		press(scroller, [JUMP, DOWN])
		await act(() => pasted)
		expect(model.getSnapshot().selection.active).toEqual({ row: 4, col: 0 })
		press(scroller, [{ key: "9", code: "Digit9" }])
		// The jump asked from A1, then the one from the pasted cells.
		await release()
		await release()

		// A5 to A6, then the row below.
		expect(model.getSnapshot().editing).toMatchObject({ row: 6, col: 0, text: "9" })
	})

	it("leave an entry the app opened meanwhile on its cell, and still widen the selection under one", async () => {
		const mounted = await mount()
		const { model, scroller } = mounted
		const jump = hold(mounted, "navigate")

		press(scroller, [JUMP])
		act(() => {
			model.startEditing("5", "enter")
		})
		await jump.release()
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
		expect(model.getSnapshot().editing?.text).toBe("5")

		act(() => model.cancelEditing())
		press(scroller, [{ ...JUMP, shiftKey: true }])
		act(() => {
			model.startEditing("5", "enter")
		})
		await jump.release()
		expect(model.getSnapshot().selection).toMatchObject({
			active: { row: 0, col: 0 },
			ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 0 }]
		})
		expect(model.getSnapshot().editing?.text).toBe("5")
	})
})

describe("an entry opened with its cell out of view", () => {
	const place = (): string => document.querySelector<HTMLElement>(".fo-sheet-editor-box")?.style.transform ?? ""

	it("brings the cell back into view for each key that opens one, once", async () => {
		const { model, scroller, handle, paint } = await mount()

		for (const init of [
			{ key: "7", code: "Digit7" },
			{ key: "F2", code: "F2" },
			{ key: "Backspace", code: "Backspace" },
			{ key: ";", code: "Semicolon", ctrlKey: true },
			{ key: "Process", keyCode: 229 }
		]) {
			act(() => handle.renderer.scrollBy(0, 1500))
			paint()
			expect(handle.cellRect({ row: 0, col: 0 })).toBeNull()

			key(scroller, init)
			paint()
			expect(model.getSnapshot().editing).not.toBeNull()
			expect(handle.cellRect({ row: 0, col: 0 })).not.toBeNull()
			expect(place()).not.toContain("-9999px")

			// Scrolled away while it is open, it stays there.
			act(() => handle.renderer.scrollBy(0, 1500))
			act(() => model.setEditText("75"))
			paint()
			expect(place()).toContain("-9999px")

			act(() => model.cancelEditing())
			act(() => handle.renderer.reveal({ row: 0, col: 0 }))
		}
	})

	it("brings it back from Ctrl+' too, and shows a row cut off at the bottom whole", async () => {
		const { model, scroller, handle, paint } = await mount()

		act(() => handle.goTo({ row: 1, col: 0 }))
		act(() => handle.renderer.scrollBy(0, 1500))
		paint()
		key(scroller, { key: "'", code: "Quote", ctrlKey: true })
		paint()
		expect(model.getSnapshot().editing?.text).toBe("1")
		expect(handle.cellRect({ row: 1, col: 0 })).not.toBeNull()
		act(() => model.cancelEditing())
		act(() => handle.renderer.scrollBy(0, 5))
		paint()

		const view = handle.renderer.currentView()
		const last = view?.rows.last ?? 0
		const cut = handle.cellRect({ row: last, col: 0 }) as { y: number; height: number }

		expect(cut.y + cut.height).toBeGreaterThan(400)

		act(() =>
			model.select({
				active: { row: last, col: 0 },
				anchor: { row: last, col: 0 },
				focus: { row: last, col: 0 },
				ranges: [{ startRow: last, startCol: 0, endRow: last, endCol: 0 }]
			})
		)
		key(scroller, { key: "7", code: "Digit7" })
		paint()

		const shown = handle.cellRect({ row: last, col: 0 }) as { y: number; height: number }

		expect(shown.y + shown.height).toBeLessThanOrEqual(400)
	})

	it("leaves the grid where it is when the cell may not be edited, or the app opens the entry", async () => {
		const { model, scroller, handle } = await mount()
		const top = (): number => handle.renderer.currentView()?.rows.scroll ?? -1

		act(() => handle.renderer.scrollBy(0, 1500))
		act(() => {
			model.startEditing(null, "edit")
		})
		expect(top()).toBe(1500)

		act(() => model.cancelEditing())
		act(() => model.setReadOnly(true))
		key(scroller, { key: "7", code: "Digit7" })
		expect(model.getSnapshot().editing).toBeNull()
		expect(top()).toBe(1500)
	})
})
