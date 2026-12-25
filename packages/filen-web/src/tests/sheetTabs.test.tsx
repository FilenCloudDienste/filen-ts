// @vitest-environment jsdom

import { webcrypto } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { SHEET_MAX_CELL_TEXT, type SheetCommand } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { label, openGrid, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// The office engine viewer's sheet tabs: each tab's menu deletes, moves, hides and shows again, duplicates and
// protects sheets, and the workbook's structure protection turns those off.

const { toasts } = vi.hoisted(() => ({ toasts: [] as string[] }))

vi.mock("sonner", () => ({ toast: { error: (message: string) => toasts.push(message), success: () => undefined } }))

const { SheetTabs } = await import("@/features/spreadsheet/tabs/sheetTabs")
const { workbookStructureLocks } = await import("@/features/spreadsheet/lib/modelStore")
const { insertSheetBefore } = await import("@/features/spreadsheet/tabs/sheetTabs.logic")
const { requestSheetTab } = await import("@/features/spreadsheet/tabs/tabRequests")

async function opened(): Promise<SheetGridModel> {
	return await openGrid(
		await workbook([
			{ name: "One", rows: [["a"]] },
			{ name: "Two", rows: [["b"]] },
			{ name: "Three", rows: [["c"]] }
		]),
		"xlsx"
	)
}

function names(model: SheetGridModel, state: "visible" | "hidden" = "visible"): string[] {
	return model
		.getSnapshot()
		.sheets.filter(sheet => sheet.state === state)
		.map(sheet => sheet.name)
}

function show(model: SheetGridModel) {
	const run = (command: SheetCommand): void => {
		void model.intent()
		void model.command(command)
	}

	return render(
		<GridHarness model={model}>
			{() => (
				<SheetTabs
					model={model}
					canEdit
					run={run}
				/>
			)}
		</GridHarness>
	)
}

function tabMenu(name: string): void {
	fireEvent.contextMenu(screen.getByRole("tab", { name }))
}

async function choose(key: Parameters<typeof label>[0]): Promise<void> {
	fireEvent.click(await screen.findByText(label(key)))
}

describe("the sheet tabs' menu", () => {
	beforeEach(() => {
		toasts.length = 0
		vi.stubGlobal("crypto", webcrypto)
	})

	it("hides a sheet and shows it again from the unhide dialog", async () => {
		const model = await opened()

		show(model)
		tabMenu("Two")
		await choose("previewSheetHide")
		await waitFor(() => {
			expect(names(model)).toEqual(["One", "Three"])
		})
		expect(screen.queryByRole("tab", { name: "Two" })).toBeNull()

		tabMenu("One")
		await choose("previewSheetUnhide")
		fireEvent.click(await screen.findByRole("radio", { name: "Two" }))
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetUnhideAction") }))
		await waitFor(() => {
			expect(names(model)).toEqual(["One", "Two", "Three"])
		})
		expect(model.getSnapshot().sheets.find(sheet => sheet.id === model.getSnapshot().sheet)?.name).toBe("Two")
	})

	it("deletes a sheet once confirmed", async () => {
		const model = await opened()

		show(model)
		tabMenu("Three")
		await choose("previewSheetDelete")
		fireEvent.click(await screen.findByRole("button", { name: label("previewSheetDelete") }))
		await waitFor(() => {
			expect(names(model)).toEqual(["One", "Two"])
		})
	})

	it("moves a sheet right, past the next tab shown", async () => {
		const model = await opened()

		show(model)
		tabMenu("One")
		await choose("previewSheetMoveRight")
		await waitFor(() => {
			expect(names(model)).toEqual(["Two", "One", "Three"])
		})
	})

	it("duplicates a sheet and shows the copy", async () => {
		const model = await opened()

		show(model)
		tabMenu("One")
		await choose("previewSheetDuplicate")
		await waitFor(() => {
			expect(names(model)).toHaveLength(4)
		})

		const snapshot = model.getSnapshot()
		const copy = snapshot.sheets.find(sheet => !["One", "Two", "Three"].includes(sheet.name))

		expect(copy).toBeDefined()
		expect(snapshot.sheet).toBe(copy?.id)
	})

	it("protects a sheet with a password and takes it off only with that password", async () => {
		const model = await opened()

		show(model)
		tabMenu("One")
		await choose("previewSheetProtect")
		fireEvent.change(await screen.findByLabelText(label("previewSheetProtectPassword")), { target: { value: "secret" } })
		fireEvent.change(screen.getByLabelText(label("previewSheetProtectConfirm")), { target: { value: "secret" } })
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetProtectAction") }))
		await waitFor(
			() => {
				expect(model.getSnapshot().layout?.protection?.hasPassword).toBe(true)
			},
			{ timeout: 20_000 }
		)

		tabMenu("One")
		await choose("previewSheetUnprotect")

		const field = await screen.findByLabelText(label("previewSheetUnprotectPassword"))

		fireEvent.change(field, { target: { value: "wrong" } })
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetUnprotectAction") }))
		expect(await screen.findByText(label("previewSheetWrongPassword"), undefined, { timeout: 20_000 })).toBeTruthy()
		expect(model.getSnapshot().layout?.protection).not.toBeNull()

		fireEvent.change(field, { target: { value: "secret" } })
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetUnprotectAction") }))
		await waitFor(
			() => {
				expect(model.getSnapshot().layout?.protection).toBeNull()
			},
			{ timeout: 20_000 }
		)
	}, 60_000)

	it("protects without a password once a typed one is cleared", async () => {
		const model = await opened()

		show(model)
		tabMenu("One")
		await choose("previewSheetProtect")

		const password = await screen.findByLabelText(label("previewSheetProtectPassword"))

		fireEvent.change(password, { target: { value: "secret" } })
		fireEvent.change(screen.getByLabelText(label("previewSheetProtectConfirm")), { target: { value: "secret" } })
		fireEvent.change(password, { target: { value: "" } })
		expect(screen.getByLabelText(label("previewSheetProtectConfirm"))).toHaveProperty("value", "")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetProtectAction") }))
		await waitFor(() => {
			expect(model.getSnapshot().layout?.protection).toEqual(expect.objectContaining({ hasPassword: false }))
		})
	})

	it("stops checking a file's password when the unprotect prompt is cancelled", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [["a"]] }]), "xlsx")

		// A file's own hash, spun as many times as Office allows.
		void model.intent()
		await model.command({
			type: "sheet.protect",
			sheet: model.getSnapshot().sheet,
			allows: [],
			hash: {
				algorithmName: "SHA-512",
				hashValue: `${"A".repeat(86)}==`,
				saltValue: "AAAAAAAAAAAAAAAAAAAAAA==",
				spinCount: 10_000_000
			}
		})

		const digest = vi.spyOn(webcrypto.subtle, "digest")

		show(model)
		tabMenu("One")
		await choose("previewSheetUnprotect")
		fireEvent.change(await screen.findByLabelText(label("previewSheetUnprotectPassword")), { target: { value: "x" } })
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetUnprotectAction") }))
		await waitFor(() => {
			expect(digest.mock.calls.length).toBeGreaterThan(64)
		})
		fireEvent.click(screen.getByRole("button", { name: /^(Cancel|cancel)$/ }))

		const spun = digest.mock.calls.length

		await new Promise(resolve => setTimeout(resolve, 100))
		expect(digest.mock.calls.length - spun).toBeLessThan(200)
		expect(model.getSnapshot().layout?.protection).not.toBeNull()
		digest.mockRestore()
	})

	it("turns the sheet changes off while the workbook's structure is protected", async () => {
		const model = await opened()

		show(model)
		tabMenu("One")
		await choose("previewSheetProtectWorkbook")
		fireEvent.click(await screen.findByRole("button", { name: label("previewSheetProtectAction") }))
		await waitFor(async () => {
			const state = await model.session.query("commandState", { sheet: model.getSnapshot().sheet, ranges: [], types: ["sheet.add"] })

			expect(state.reasons[0]).toBe("protectedWorkbook")
		})

		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		tabMenu("Two")

		const insert = (await screen.findByText(label("previewSheetInsertSheet"))).closest("[role=menuitem]")

		await waitFor(() => {
			expect(insert?.getAttribute("aria-disabled") ?? insert?.hasAttribute("data-disabled")).toBeTruthy()
		})
		expect(await screen.findByText(label("previewSheetUnprotectWorkbook"))).toBeTruthy()
	})
})

// The sheet.* keys for the tab menu's Duplicate, Move, Hide and Unhide ask the tabs for them (sheetBody.tsx), which run
// what the menu runs, for the sheet on show, behind the menu's own gating.
describe("the keyboard's tab requests", () => {
	beforeEach(() => {
		toasts.length = 0
		vi.stubGlobal("crypto", webcrypto)
	})

	function request(model: SheetGridModel, kind: Parameters<typeof requestSheetTab>[1]): void {
		act(() => {
			requestSheetTab(model, kind)
		})
	}

	function active(model: SheetGridModel): string | undefined {
		const snapshot = model.getSnapshot()

		return snapshot.sheets.find(sheet => sheet.id === snapshot.sheet)?.name
	}

	it("moves the sheet on show right and back left, and not past the first tab", async () => {
		const model = await opened()

		show(model)
		request(model, "moveLeft")
		request(model, "moveRight")
		await waitFor(() => {
			expect(names(model)).toEqual(["Two", "One", "Three"])
		})

		request(model, "moveLeft")
		await waitFor(() => {
			expect(names(model)).toEqual(["One", "Two", "Three"])
		})
	})

	it("duplicates the sheet on show and shows the copy", async () => {
		const model = await opened()

		show(model)
		request(model, "duplicate")
		await waitFor(() => {
			expect(names(model)).toHaveLength(4)
		})
		expect(["One", "Two", "Three"]).not.toContain(active(model))
	})

	it("hides the sheet on show, showing the next, and asks which hidden sheet to show again", async () => {
		const model = await opened()

		show(model)
		request(model, "hide")
		await waitFor(() => {
			expect(names(model)).toEqual(["Two", "Three"])
		})
		expect(active(model)).toBe("Two")

		request(model, "unhide")
		fireEvent.click(await screen.findByRole("radio", { name: "One" }))
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetUnhideAction") }))
		await waitFor(() => {
			expect(names(model)).toEqual(["One", "Two", "Three"])
		})
	})

	it("changes no sheet while the workbook's structure is protected, says why, and tells the ribbon it is locked", async () => {
		const model = await opened()
		const locks: boolean[] = []

		function Reader() {
			locks.push(workbookStructureLocks.useValue(model))

			return null
		}

		show(model)
		render(<Reader />)
		request(model, "protectWorkbook")
		fireEvent.click(await screen.findByRole("button", { name: label("previewSheetProtectAction") }))
		await waitFor(async () => {
			const state = await model.session.query("commandState", { sheet: model.getSnapshot().sheet, ranges: [], types: ["sheet.add"] })

			expect(state.reasons[0]).toBe("protectedWorkbook")
		})
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})

		expect(locks.at(-1)).toBe(true)

		toasts.length = 0
		request(model, "duplicate")
		request(model, "moveRight")
		request(model, "hide")
		request(model, "rename")
		request(model, "delete")
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})

		expect(names(model)).toEqual(["One", "Two", "Three"])
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(toasts).toHaveLength(5)
		expect(toasts.every(message => label("previewSheetProtectedWorkbook").test(message))).toBe(true)
	})

	it("says a workbook needs a visible sheet when the ribbon deletes or hides its only one", async () => {
		const model = await openGrid(await workbook([{ name: "Only", rows: [["a"]] }]), "xlsx")

		show(model)
		request(model, "delete")
		request(model, "hide")
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})

		expect(names(model)).toEqual(["Only"])
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(toasts).toEqual([
			expect.stringMatching(label("previewSheetLastSheet")),
			expect.stringMatching(label("previewSheetLastSheet"))
		])
	})
})

describe("the sheet tabs while an entry is open", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	function sheetId(model: SheetGridModel, name: string): number | undefined {
		return model.getSnapshot().sheets.find(sheet => sheet.name === name)?.id
	}

	it("keeps a formula open on its sheet to point at another one, as Excel's point mode does", async () => {
		const model = await opened()
		const one = sheetId(model, "One")

		show(model)
		act(() => {
			model.startEditing("=1+", "enter")
		})

		const tab = screen.getByRole("tab", { name: "Two" })

		// The press does not take focus from the editor (its blur would commit the incomplete formula).
		expect(fireEvent.mouseDown(tab, { button: 0 })).toBe(false)
		fireEvent.click(tab)
		await waitFor(() => {
			expect(model.getSnapshot().sheet).toBe(sheetId(model, "Two"))
		})
		expect(model.getSnapshot().editing).toMatchObject({ sheet: one, text: "=1+" })

		act(() => {
			model.setEditText("=1+Two!A1")
		})

		let kept = false

		await act(async () => {
			kept = await model.commitEditing(null)
		})

		expect(kept).toBe(true)
		expect(model.getSnapshot().sheet).toBe(one)
		expect(model.getSnapshot().editing).toBeNull()

		const cell = await model.session.query("cell", { sheet: one ?? 0, row: 0, col: 0 })

		expect(cell.input).toBe("=1+Two!A1")
	})

	it("commits a plain entry before showing the sheet chosen", async () => {
		const model = await opened()
		const one = sheetId(model, "One")

		show(model)
		act(() => {
			model.startEditing("typed", "enter")
		})

		const tab = screen.getByRole("tab", { name: "Two" })

		expect(fireEvent.mouseDown(tab, { button: 0 })).toBe(true)
		fireEvent.click(tab)
		await waitFor(() => {
			expect(model.getSnapshot().sheet).toBe(sheetId(model, "Two"))
		})
		expect(model.getSnapshot().editing).toBeNull()
		expect((await model.session.query("cell", { sheet: one ?? 0, row: 0, col: 0 })).input).toBe("typed")
	})
	it("hides no sheet whose entry cannot be committed, the entry open again on it", async () => {
		const model = await opened()
		const long = "x".repeat(SHEET_MAX_CELL_TEXT + 1)
		const refused = vi.fn()

		show(model)
		model.setRefusalHandler(refused)
		act(() => {
			model.startEditing(long, "enter")
		})
		tabMenu("One")
		await choose("previewSheetHide")
		await waitFor(() => {
			expect(refused).toHaveBeenCalledTimes(1)
		})
		await act(() => model.answered())

		expect(names(model)).toEqual(["One", "Two", "Three"])
		expect(model.getSnapshot().sheet).toBe(sheetId(model, "One"))
		expect(model.getSnapshot().editing?.text).toBe(long)
	})
})

describe("Shift+F11", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	it("inserts a new sheet in front of the active one and shows it, as Excel's Insert Sheet does", async () => {
		const model = await opened()
		const two = model.getSnapshot().sheets.find(sheet => sheet.name === "Two")?.id

		act(() => {
			model.setSheet(two ?? 0)
		})
		await act(async () => {
			await insertSheetBefore(model, "Sheet4")
		})

		expect(names(model)).toEqual(["One", "Sheet4", "Two", "Three"])

		const snapshot = model.getSnapshot()

		expect(snapshot.sheets.find(sheet => sheet.id === snapshot.sheet)?.name).toBe("Sheet4")
	})

	it("counts hidden sheets in the position", async () => {
		const model = await opened()
		const sheets = model.getSnapshot().sheets
		const two = sheets.find(sheet => sheet.name === "Two")?.id ?? 0
		const three = sheets.find(sheet => sheet.name === "Three")?.id ?? 0

		await act(async () => {
			await model.command({ type: "sheet.state", sheet: two, state: "hidden" })
			model.setSheet(three)
			await insertSheetBefore(model, "Sheet4")
		})

		expect(model.getSnapshot().sheets.map(sheet => sheet.name)).toEqual(["One", "Two", "Sheet4", "Three"])
	})
})

describe("the tab row's arrow keys", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	function active(model: SheetGridModel): string | undefined {
		const snapshot = model.getSnapshot()

		return snapshot.sheets.find(sheet => sheet.id === snapshot.sheet)?.name
	}

	async function settle(): Promise<void> {
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 50))
		})
	}

	it("show the next sheet from a tab", async () => {
		const model = await opened()

		show(model)
		fireEvent.keyDown(screen.getByRole("tab", { name: "One" }), { key: "ArrowRight" })
		await waitFor(() => {
			expect(active(model)).toBe("Two")
		})
	})

	it("stay with the menu button beside the active tab", async () => {
		const model = await opened()

		show(model)
		fireEvent.keyDown(screen.getByRole("button", { name: label("previewSheetTabMenu") }), { key: "ArrowRight" })
		await settle()
		expect(active(model)).toBe("One")
	})

	it("stay with an open tab menu", async () => {
		const model = await opened()

		show(model)
		tabMenu("One")

		const item = (await screen.findByText(label("previewSheetDuplicate"))).closest("[role=menuitem]")

		expect(item).not.toBeNull()
		fireEvent.keyDown(item ?? document.body, { key: "ArrowRight" })
		fireEvent.keyDown(item ?? document.body, { key: "F2" })
		await settle()
		expect(active(model)).toBe("One")
		expect(screen.queryByLabelText(label("previewSpreadsheetSheetName"))).toBeNull()
	})
})

function shownName(model: SheetGridModel): string | undefined {
	const { sheets, sheet } = model.getSnapshot()

	return sheets.find(entry => entry.id === sheet)?.name
}

async function settled(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 20))
	})
}

// jsdom has no DragEvent: a MouseEvent carries the pointer's position and modifier keys a drop reads.
class TestDragEvent extends MouseEvent {}

function dataTransfer(): { dropEffect: string; effectAllowed: string; setData: () => void } {
	return { dropEffect: "none", effectAllowed: "all", setData: () => undefined }
}

function drag(from: string, to: string, init: { clientX?: number; ctrlKey?: boolean } = {}): void {
	const transfer = dataTransfer()
	const target = screen.getByRole("tab", { name: to })

	fireEvent.dragStart(screen.getByRole("tab", { name: from }), { dataTransfer: transfer })
	fireEvent.dragOver(target, { dataTransfer: transfer, ...init })
	fireEvent.drop(target, { dataTransfer: transfer, ...init })
}

describe("the sheet tabs dragged", () => {
	beforeEach(() => {
		toasts.length = 0
		vi.stubGlobal("crypto", webcrypto)
		vi.stubGlobal("DragEvent", TestDragEvent)
	})

	it("moves a sheet to where its tab is dropped", async () => {
		const model = await opened()

		show(model)
		// jsdom lays nothing out: a drop at x 0 is on a tab's first half (before it), past it on its second.
		drag("One", "Three", { clientX: 1 })
		await waitFor(() => {
			expect(names(model)).toEqual(["Two", "Three", "One"])
		})

		drag("One", "Two", { clientX: 0 })
		await waitFor(() => {
			expect(names(model)).toEqual(["One", "Two", "Three"])
		})
	})

	it("copies a sheet where its tab is dropped with Ctrl held, and shows the copy", async () => {
		const model = await opened()

		show(model)
		drag("One", "Three", { clientX: 0, ctrlKey: true })
		await waitFor(() => {
			expect(names(model)).toHaveLength(4)
		})

		const snapshot = model.getSnapshot()

		expect(names(model)[0]).toBe("One")
		expect(names(model)[3]).toBe("Three")
		expect(snapshot.sheets[2]?.id).toBe(snapshot.sheet)
	})

	it("leaves the order alone when a tab is dropped where it is", async () => {
		const model = await opened()
		const command = vi.spyOn(model, "command")

		show(model)
		drag("Two", "Three", { clientX: 0 })
		drag("Two", "One", { clientX: 1 })
		await settled()
		expect(names(model)).toEqual(["One", "Two", "Three"])
		expect(command.mock.calls.filter(([sent]) => sent.type === "sheet.move")).toEqual([])
	})
})

describe("the sheet tabs grouped", () => {
	beforeEach(() => {
		toasts.length = 0
		vi.stubGlobal("crypto", webcrypto)
	})

	function groupNames(model: SheetGridModel): string[] {
		const { sheets, group } = model.getSnapshot()

		return group.map(id => sheets.find(sheet => sheet.id === id)?.name ?? "")
	}

	it("groups with Shift- and Ctrl-click, makes an entry on every grouped sheet as one step, and ungroups", async () => {
		const model = await opened()

		show(model)
		fireEvent.click(screen.getByRole("tab", { name: "Three" }), { shiftKey: true })
		expect(groupNames(model)).toEqual(["One", "Two", "Three"])
		fireEvent.click(screen.getByRole("tab", { name: "Two" }), { ctrlKey: true })
		expect(groupNames(model)).toEqual(["One", "Three"])
		expect(document.querySelector("[data-sheet-group]")).not.toBeNull()

		const { sheet, sheets } = model.getSnapshot()

		void model.intent()
		await model.command({ type: "cells.set", sheet, cells: { rows: Uint32Array.of(4), cols: Uint16Array.of(0), inputs: ["grouped"] } })

		const read = async (name: string) => {
			const id = sheets.find(entry => entry.name === name)?.id ?? -1

			return (await model.session.query("cell", { sheet: id, row: 4, col: 0 })).input
		}

		expect([await read("One"), await read("Two"), await read("Three")]).toEqual(["grouped", "", "grouped"])

		await model.undo()
		expect([await read("One"), await read("Three")]).toEqual(["", ""])

		tabMenu("One")
		await choose("previewSheetUngroup")
		expect(model.getSnapshot().group).toEqual([])
	})

	it("ungroups when a sheet outside the group is shown", async () => {
		const model = await opened()

		show(model)
		fireEvent.click(screen.getByRole("tab", { name: "Two" }), { ctrlKey: true })
		expect(groupNames(model)).toEqual(["One", "Two"])
		fireEvent.click(screen.getByRole("tab", { name: "Two" }))
		await waitFor(() => {
			expect(shownName(model)).toBe("Two")
		})
		expect(groupNames(model)).toEqual(["One", "Two"])
		fireEvent.click(screen.getByRole("tab", { name: "Three" }))
		await waitFor(() => {
			expect(shownName(model)).toBe("Three")
		})
		expect(model.getSnapshot().group).toEqual([])
	})
})

// jsdom lays nothing out: tabs 100 wide in a bar 300 wide, the active one 20 wider by its menu button.
describe("the active sheet's tab", () => {
	const TAB = 100
	const MENU = 20
	const BAR = 300

	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			const list = this.closest("[role=tablist]")

			if (list === null) {
				return new DOMRect()
			}

			if (this === list) {
				return new DOMRect(50, 0, BAR, 28)
			}

			const wrappers = [...list.children]
			const index = wrappers.findIndex(wrapper => wrapper.contains(this))
			const active = wrappers.findIndex(wrapper => wrapper.querySelector("[aria-selected=true]") !== null)
			const left = 50 - list.scrollLeft + index * TAB + (index > active ? MENU : 0)

			return new DOMRect(left, 0, TAB + (index === active && this === wrappers[index] ? MENU : 0), 28)
		})
		vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(BAR)
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
			return Math.max(BAR, this.children.length * TAB + MENU)
		})
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	async function openedWith(count: number, active = 0): Promise<SheetGridModel> {
		const model = await openGrid(
			await workbook(Array.from({ length: count }, (_, index) => ({ name: `S${String(index + 1)}`, rows: [["a"]] }))),
			"xlsx"
		)

		model.setSheet(model.getSnapshot().sheets[active]?.id ?? 0)

		return model
	}

	function id(model: SheetGridModel, index: number): number {
		return model.getSnapshot().sheets[index]?.id ?? 0
	}

	// A pointer's click on a tab, its sheet shown once the entry being typed is dealt with.
	async function click(name: string, detail = 1): Promise<void> {
		await act(async () => {
			fireEvent.click(screen.getByRole("tab", { name }), { detail })
			await vi.advanceTimersByTimeAsync(0)
		})
		expect(screen.getByRole("tab", { name }).getAttribute("aria-selected")).toBe("true")
	}

	function bar(): HTMLElement {
		return screen.getByRole("tablist")
	}

	it("is in view, its menu button too, when the workbook opens on a far sheet", async () => {
		show(await openedWith(8, 7))
		expect(bar().scrollLeft).toBe(8 * TAB + MENU - BAR)
	})

	it("comes into view when another sheet is shown, without taking focus, and only as far as it must", async () => {
		const model = await openedWith(8)

		show(model)
		expect(bar().scrollLeft).toBe(0)

		act(() => {
			model.setSheet(id(model, 5))
		})
		expect(bar().scrollLeft).toBe(6 * TAB + MENU - BAR)
		expect(document.activeElement).toBe(document.body)

		// In view already.
		act(() => {
			model.setSheet(id(model, 4))
		})
		expect(bar().scrollLeft).toBe(6 * TAB + MENU - BAR)

		act(() => {
			model.setSheet(id(model, 1))
		})
		expect(bar().scrollLeft).toBe(TAB)
	})

	it("comes into view for a sheet added from the bar", async () => {
		const model = await openedWith(8)

		show(model)
		fireEvent.click(screen.getByRole("button", { name: /add sheet|previewSpreadsheetAddSheet/i }))
		await waitFor(() => {
			expect(names(model)).toHaveLength(9)
			expect(model.getSnapshot().sheet).toBe(id(model, 8))
		})
		expect(bar().scrollLeft).toBe(9 * TAB + MENU - BAR)
	})

	it("comes into view once a sheet shown before its tab is there gets one", async () => {
		const model = await openedWith(8)
		const last = id(model, 7)

		await act(async () => {
			await model.command({ type: "sheet.state", sheet: last, state: "hidden" })
		})
		show(model)
		act(() => {
			model.setSheet(last)
		})
		expect(bar().scrollLeft).toBe(0)

		await act(async () => {
			await model.command({ type: "sheet.state", sheet: last, state: "visible" })
		})
		expect(bar().scrollLeft).toBe(8 * TAB + MENU - BAR)
	})

	it("is followed when its sheet moves, and leaves the user's scrolling alone on a rename", async () => {
		const model = await openedWith(8)

		show(model)
		await act(async () => {
			await model.command({ type: "sheet.move", sheet: id(model, 0), to: 7 })
		})
		expect(names(model)[7]).toBe("S1")
		expect(bar().scrollLeft).toBe(8 * TAB + MENU - BAR)

		bar().scrollLeft = 0
		await act(async () => {
			await model.command({ type: "sheet.rename", sheet: id(model, 7), name: "Renamed" })
		})
		expect(screen.getByRole("tab", { name: "Renamed" })).toBeTruthy()
		expect(bar().scrollLeft).toBe(0)
	})

	it("stays where the user scrolled away from it while sheets before it go", async () => {
		const model = await openedWith(10, 9)

		show(model)
		bar().scrollLeft = 0

		for (const name of ["S2", "S3"]) {
			tabMenu(name)
			await choose("previewSheetHide")
			await waitFor(() => {
				expect(names(model)).not.toContain(name)
			})
			expect(bar().scrollLeft).toBe(0)
		}

		// Moved itself, it is followed.
		await act(async () => {
			await model.command({ type: "sheet.move", sheet: id(model, 9), to: 8 })
		})
		expect(bar().scrollLeft).toBe(7 * TAB + MENU - BAR)
	})

	it("stays in view when the sheet shown before it is hidden from under it", async () => {
		const model = await openedWith(12, 2)

		show(model)
		bar().scrollLeft = 500
		act(() => {
			requestSheetTab(model, "hide")
		})
		await waitFor(() => {
			expect(names(model)).toHaveLength(11)
		})
		expect(model.getSnapshot().sheet).toBe(id(model, 3))
		expect(bar().scrollLeft).toBe(2 * TAB)
	})

	it("comes into view after a click only once a second click could no longer make it a double click", async () => {
		const model = await openedWith(8)

		show(model)
		vi.useFakeTimers()
		await click("S3")
		act(() => {
			vi.advanceTimersByTime(400)
		})
		expect(bar().scrollLeft).toBe(0)

		act(() => {
			vi.advanceTimersByTime(200)
		})
		expect(bar().scrollLeft).toBe(3 * TAB + MENU - BAR)
	})

	it("comes into view at once when another sheet is shown right after a click, or a key presses its tab", async () => {
		const model = await openedWith(8)

		show(model)
		vi.useFakeTimers()
		await click("S3")
		act(() => {
			model.setSheet(id(model, 5))
		})
		expect(bar().scrollLeft).toBe(6 * TAB + MENU - BAR)

		await click("S8", 0)
		expect(bar().scrollLeft).toBe(8 * TAB + MENU - BAR)
	})

	it("does not take back a scroll made right after the click", async () => {
		const model = await openedWith(8)

		show(model)
		vi.useFakeTimers()
		await click("S3")
		bar().scrollLeft = 400
		act(() => {
			vi.advanceTimersByTime(1000)
		})
		expect(bar().scrollLeft).toBe(400)
	})
})

describe("the protection dialogs closing", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)

		// An exit animation that never ends holds the closing dialog on screen.
		const never = new Promise<never>(() => undefined)

		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: never, pending: false, playState: "running" }]
		})
	})

	afterEach(() => {
		Reflect.deleteProperty(Element.prototype, "getAnimations")
	})

	async function closing(): Promise<HTMLElement> {
		return await waitFor(() => {
			const dialog = document.querySelector<HTMLElement>("[role=dialog][data-closed]")

			if (dialog === null) {
				throw new Error("no dialog is closing")
			}

			return dialog
		})
	}

	function heading(dialog: HTMLElement): string {
		return dialog.querySelector("h2")?.textContent ?? ""
	}

	it("keep Protect workbook's words, with no sheet actions to allow", async () => {
		show(await opened())
		tabMenu("One")
		await choose("previewSheetProtectWorkbook")
		await screen.findByLabelText(label("previewSheetProtectPassword"))
		fireEvent.click(screen.getByRole("button", { name: /cancel$/i }))

		const dialog = await closing()

		expect(heading(dialog)).toMatch(label("previewSheetProtectWorkbookTitle"))
		expect(dialog.querySelectorAll("input[type=checkbox]")).toHaveLength(0)
	})

	it("keep Unprotect workbook's title", async () => {
		const model = await opened()

		void model.intent()
		await model.command({
			type: "workbook.protect",
			structure: true,
			windows: false,
			hash: { algorithmName: "SHA-512", hashValue: `${"A".repeat(86)}==`, saltValue: "AAAAAAAAAAAAAAAAAAAAAA==", spinCount: 1 }
		})
		show(model)
		await settled()
		tabMenu("One")
		await choose("previewSheetUnprotectWorkbook")
		await screen.findByLabelText(label("previewSheetUnprotectPassword"))
		fireEvent.click(screen.getByRole("button", { name: /cancel$/i }))
		expect(heading(await closing())).toMatch(label("previewSheetUnprotectWorkbookTitle"))
	})
})
