import { describe, expect, it, vi } from "vitest"
import type {
	SheetCommand,
	SheetCommandResult,
	SheetGroupAction,
	SheetGroupResult,
	SheetLayout,
	SheetRefusal
} from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { MACRO_CELL, type MacroTypedCells } from "@filen/office/core/macros/bridge/protocol"
import { MacroBridge, MacroBridgeRefusal } from "@/features/office/macros/bridge"
import { SheetMacroHost, SheetMacroUndoError, sheetMacroAdapter } from "@/features/spreadsheet/macros/sheetMacroHost"
import { SheetMacroRun } from "@/features/spreadsheet/macros/sheetMacroRun"
import { i18n } from "@/lib/i18n"
import { openGrid, sessionOf, workbook } from "@/tests/sheetMenusFixtures"

// The workbook's side of a macro run against a fake grid: every write goes through the grid's command path inside one
// history group, a refusal is the app's own words, the group past the history budget stops the run, and [Undo run]
// undoes the run's step and never a later edit. The run's reads (names, extents) are current before the first call.

const REFUSED: SheetRefusal = { reason: "readOnly" }
const SIGNAL = new AbortController().signal

function layout(rows: number, cols: number, objects: readonly { name: string; macro?: string }[] = []): SheetLayout {
	return {
		rowCount: rows,
		colCount: cols,
		rows: {
			defaultSize: 20,
			indices: new Uint32Array(),
			sizes: new Float32Array(),
			styles: new Uint32Array(),
			flags: new Uint16Array()
		},
		cols: {
			defaultSize: 64,
			indices: new Uint32Array(),
			sizes: new Float32Array(),
			styles: new Uint32Array(),
			flags: new Uint16Array()
		},
		extensions: { drawings: { part: "xl/drawings/drawing1.xml", objects } }
	} as unknown as SheetLayout
}

interface Fake {
	readonly model: SheetGridModel
	readonly commands: SheetCommand[]
	readonly groups: SheetGroupAction[]
	readonly queries: { name: string; request: unknown }[]
	version: number
	refuse: SheetRefusal | null
	// Cells ("row:col") the session refuses as locked: a write holding one is refused whole.
	readonly locked: Set<string>
	groupOk: boolean
	// The grid's read-only flag: the view may not be edited (a file shared read-only, one renamed to another format).
	readOnly: boolean
	steps: number
	group: string[]
	readonly setGroup: ReturnType<typeof vi.fn>
	readonly undo: ReturnType<typeof vi.fn>
	readonly layouts: ReturnType<typeof vi.fn>
	clip: number
}

function fake(): Fake {
	const sheets = [
		{ id: 1, name: "Data", state: "visible", kind: "worksheet", ready: true },
		{ id: 2, name: "Other", state: "visible", kind: "worksheet", ready: true },
		{ id: 4, name: "Machinery", state: "veryHidden", kind: "worksheet", ready: true }
	]
	const state: Fake = {
		model: null as unknown as SheetGridModel,
		commands: [],
		groups: [],
		queries: [],
		version: 1,
		refuse: null,
		locked: new Set(),
		groupOk: true,
		readOnly: false,
		steps: 1,
		group: [],
		setGroup: vi.fn((ids: number[]) => {
			state.group = ids.map(String)
		}),
		undo: vi.fn(() => {
			state.version++

			return Promise.resolve({ ok: true, change: {} } as unknown as SheetCommandResult)
		}),
		layouts: vi.fn((sheet: number) => Promise.resolve(layout(sheet === 2 ? 50 : 10, sheet === 2 ? 8 : 3))),
		clip: 7
	}
	let shown = 1
	// The version the run's step left; an edit made since moves the version on.
	let committed: number | null = null
	let selection = {
		active: { row: 0, col: 0 },
		anchor: { row: 0, col: 0 },
		focus: { row: 0, col: 0 },
		ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }]
	}
	const model = {
		getSnapshot: () => ({
			sheets,
			sheet: shown,
			group: state.group,
			selection,
			state: { version: state.version },
			readOnly: state.readOnly
		}),
		setGroup: state.setGroup,
		groupStep: () => (committed === state.version ? { id: 1, applied: true } : null),
		answered: () => Promise.resolve(),
		intent: vi.fn(() => Promise.resolve({ state: "editable" })),
		layout: (sheet: number) => (sheet === 1 ? layout(10, 3, [{ name: "Fill button", macro: "[0]!Fill" }, { name: "Plain" }]) : null),
		setSheet: (sheet: number) => {
			shown = sheet
		},
		select: (next: typeof selection) => {
			selection = next
		},
		group: (action: SheetGroupAction): Promise<SheetGroupResult> => {
			state.groups.push(action)
			committed = action === "commit" && state.groupOk && state.steps > 0 ? state.version : null

			return Promise.resolve(
				state.groupOk
					? ({ ok: true, change: {}, steps: action === "commit" ? state.steps : 0 } as unknown as SheetGroupResult)
					: ({ ok: false, refusal: { reason: "unsupported", detail: "group" }, state: {} } as unknown as SheetGroupResult)
			)
		},
		command: (command: SheetCommand): Promise<SheetCommandResult> => {
			state.commands.push(command)

			if (state.refuse !== null) {
				return Promise.resolve({ ok: false, refusal: state.refuse, state: {} } as unknown as SheetCommandResult)
			}

			if (command.type === "cells.values" && lockedIn(state, command.cells).length > 0) {
				return Promise.resolve({ ok: false, refusal: { reason: "protectedSheet" }, state: {} } as unknown as SheetCommandResult)
			}

			state.version++

			if (command.type === "sheet.add") {
				sheets.push({ id: 3, name: "Sheet3", state: "visible", kind: "worksheet", ready: true })
			}

			return Promise.resolve({ ok: true, change: {} } as unknown as SheetCommandResult)
		},
		undo: state.undo,
		session: {
			layout: state.layouts,
			query: (name: string, request: unknown) => {
				state.queries.push({ name, request })

				switch (name) {
					case "names.list":
						return Promise.resolve([
							{ name: "Shown", sheet: null, formula: "Data!$A$1" },
							{ name: "Secret", sheet: 1, formula: "Other!$A:$A", hidden: true }
						])
					case "find":
						return Promise.resolve({ cells: Uint32Array.of(1, 4, 2, 1, 9, 0), more: false, version: 1 })
					case "copy":
						return Promise.resolve({ clip: state.clip, text: `copy ${String(state.clip)}` })
					case "codeNames":
						return Promise.resolve([{ sheet: 1, codeName: "Sheet1" }])
					case "cells.refusals": {
						const locked = lockedIn(state, (request as { cells: MacroTypedCells }).cells)

						return Promise.resolve({
							refused: Uint32Array.from(locked),
							refusal: locked.length === 0 ? null : { reason: "protectedSheet" }
						})
					}
					case "extents":
						return Promise.resolve([
							{ sheet: 1, rows: 10, cols: 3 },
							{ sheet: 2, rows: 50, cols: 8 }
						])
					default:
						return Promise.resolve(null)
				}
			}
		}
	}

	Object.assign(state, { model: model as unknown as SheetGridModel })

	return state
}

function lockedIn(state: Fake, written: MacroTypedCells): number[] {
	const locked: number[] = []

	for (let i = 0; i < written.rows.length; i++) {
		if (state.locked.has(`${String(written.rows[i])}:${String(written.cols[i])}`)) {
			locked.push(i)
		}
	}

	return locked
}

function cells(entries: readonly (readonly [number, number, number])[]): MacroTypedCells {
	return {
		rows: Uint32Array.from(entries, entry => entry[0]),
		cols: Uint16Array.from(entries, entry => entry[1]),
		kinds: Uint8Array.of(...entries.map(() => MACRO_CELL.NUMBER)),
		numbers: Float64Array.from(entries, entry => entry[2]),
		strings: []
	}
}

function host(state: Fake): SheetMacroHost {
	return new SheetMacroHost({ model: state.model, refusalText: refusal => `refused: ${refusal.reason}` })
}

describe("the workbook's macro host", () => {
	it("opens the history group once the run's reads are current, writes inside it, and commits it as one step", async () => {
		const state = fake()
		const sheetHost = host(state)

		state.group = ["1", "2"]
		sheetHost.beginGroup(() => undefined)
		await sheetHost.ready()

		// Sheets grouped on the tabs are ungrouped. Nothing else is read until a formula preview is costed: then the
		// names (hidden ones too) and every sheet's extent, without fetching any sheet's layout.
		expect(state.setGroup).toHaveBeenCalledWith([])
		expect(state.groups).toEqual(["begin"])
		expect(state.queries).toEqual([])
		await sheetHost.previewReady()
		expect(state.queries.map(query => query.name)).toEqual(["names.list", "extents"])
		expect(state.layouts).not.toHaveBeenCalled()
		expect(sheetHost.definedNames()).toEqual([
			{ name: "Shown", refersTo: "=Data!$A$1", visible: true },
			{ name: "Secret", refersTo: "=Other!$A:$A", visible: false, sheet: 1 }
		])
		expect(sheetHost.extent(2)).toEqual({ rows: 50, cols: 8 })

		expect(await sheetHost.write({ sheet: 2, cells: cells([[99, 9, 1]]) })).toEqual({})
		expect(sheetHost.extent(2)).toEqual({ rows: 100, cols: 10 })
		expect(state.commands[0]).toMatchObject({ type: "cells.values", sheet: 2 })
		expect(await sheetHost.endGroup("commit")).toBe("changed")
		expect(state.groups).toEqual(["begin", "commit"])
	})

	it("refuses every write when the group did not open, and outside a run", async () => {
		const state = fake()
		const sheetHost = host(state)

		expect(await sheetHost.write({ sheet: 1, cells: cells([[0, 0, 1]]) })).toBeInstanceOf(MacroBridgeRefusal)

		state.groupOk = false
		sheetHost.beginGroup(() => undefined)
		await sheetHost.ready()

		const refused = await sheetHost.command({ type: "cells.clear", sheet: 1, ranges: [], what: "all" })

		expect(refused).toBeInstanceOf(MacroBridgeRefusal)
		expect(state.commands).toEqual([])
		expect(await sheetHost.endGroup("commit")).toBe("unchanged")
	})

	it("refuses every write in a view the user may not edit, which the session is never told of", async () => {
		const state = fake()
		const sheetHost = host(state)

		state.readOnly = true
		sheetHost.beginGroup(() => undefined)
		await sheetHost.ready()

		expect(await sheetHost.write({ sheet: 1, cells: cells([[0, 0, 1]]) })).toBeInstanceOf(MacroBridgeRefusal)
		expect(await sheetHost.command({ type: "cells.clear", sheet: 1, ranges: [], what: "all" })).toBeInstanceOf(MacroBridgeRefusal)
		expect(state.groups).toEqual([])
		expect(state.commands).toEqual([])
		expect(await sheetHost.endGroup("commit")).toBe("unchanged")

		// Turned read-only once the group opened: the write is refused as the user's would be.
		state.readOnly = false
		sheetHost.beginGroup(() => undefined)
		await sheetHost.ready()
		state.readOnly = true

		const refused = await sheetHost.write({ sheet: 1, cells: cells([[0, 0, 1]]) })

		expect(refused).toBeInstanceOf(MacroBridgeRefusal)
		expect(refused).toEqual(new MacroBridgeRefusal("refused: readOnly"))
		expect(state.commands).toEqual([])
	})

	it("answers a refused edit in the app's words, and stops the run when the group outgrows the history budget", async () => {
		const state = fake()
		const sheetHost = host(state)
		const overflow = vi.fn()

		sheetHost.beginGroup(overflow)
		state.refuse = REFUSED

		expect(await sheetHost.write({ sheet: 1, cells: cells([[0, 0, 1]]) })).toEqual(new MacroBridgeRefusal("refused: readOnly"))
		expect(overflow).not.toHaveBeenCalled()

		state.refuse = { reason: "tooLarge", detail: "history" }
		await sheetHost.write({ sheet: 1, cells: cells([[0, 0, 1]]) })
		expect(overflow).toHaveBeenCalledTimes(1)
		expect(await sheetHost.endGroup("rollback")).toBe("unchanged")
		expect(state.groups).toEqual(["begin", "rollback"])
	})

	it("writes the cells the session allows when it refuses a write for some of them, and answers the first refusal", async () => {
		const state = fake()
		const sheetHost = host(state)

		sheetHost.beginGroup(() => undefined)
		await sheetHost.ready()
		state.locked.add("0:1")

		// A1 from an earlier statement, B1 locked: A1 and C1 are still written, B1 is the error.
		expect(
			await sheetHost.write(
				{
					sheet: 1,
					cells: cells([
						[0, 0, 1],
						[0, 1, 2],
						[0, 2, 3]
					])
				},
				SIGNAL
			)
		).toEqual(new MacroBridgeRefusal("refused: protectedSheet"))
		expect(state.queries.map(query => query.name)).toEqual(["cells.refusals"])
		expect(state.commands).toHaveLength(2)
		expect(state.commands[1]).toMatchObject({ type: "cells.values", sheet: 1 })

		const written = (state.commands[1] as { cells: MacroTypedCells }).cells

		expect([...written.cols]).toEqual([0, 2])
		expect([...written.numbers]).toEqual([1, 3])

		// Only locked cells: nothing is written. A refusal for the write as such is never split.
		state.commands.length = 0
		expect(await sheetHost.write({ sheet: 1, cells: cells([[0, 1, 2]]) }, SIGNAL)).toEqual(
			new MacroBridgeRefusal("refused: protectedSheet")
		)
		expect(state.commands).toHaveLength(1)

		state.commands.length = 0
		state.queries.length = 0
		state.refuse = REFUSED
		expect(await sheetHost.write({ sheet: 1, cells: cells([[0, 0, 1]]) }, SIGNAL)).toEqual(new MacroBridgeRefusal("refused: readOnly"))
		expect(state.queries).toEqual([])
		expect(await sheetHost.endGroup("commit")).toBe("changed")
	})

	it("pastes only this run's latest copy, with its text, finds as pairs and lists shapes with their macros", async () => {
		const state = fake()
		const sheetHost = host(state)
		const copy = { type: "copy", sheet: 1, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 } } as const

		sheetHost.beginGroup(() => undefined)
		await sheetHost.ready()

		expect(await sheetHost.command({ type: "clipboard.paste", sheet: 1, at: { row: 0, col: 0 }, clip: 7 })).toBeInstanceOf(
			MacroBridgeRefusal
		)
		expect(await sheetHost.query(copy, SIGNAL)).toEqual({ clip: 7 })
		expect(await sheetHost.command({ type: "clipboard.paste", sheet: 1, at: { row: 5, col: 0 }, clip: 7 })).toEqual({})
		expect(state.commands.at(-1)).toEqual({ type: "clipboard.paste", sheet: 1, at: { row: 5, col: 0 }, text: "copy 7", clip: 7 })
		expect(state.queries.find(query => query.name === "copy")?.request).toMatchObject({ cut: false })

		// Only the latest copy's text is kept: an earlier one is refused, as the session holds only its latest.
		state.clip = 8
		expect(await sheetHost.query(copy, SIGNAL)).toEqual({ clip: 8 })
		expect(await sheetHost.command({ type: "clipboard.paste", sheet: 1, at: { row: 0, col: 0 }, clip: 7 })).toEqual(
			new MacroBridgeRefusal(i18n.getFixedT(null, "preview")("previewOfficeMacroRefusedClipGone"))
		)
		expect(await sheetHost.command({ type: "clipboard.paste", sheet: 1, at: { row: 0, col: 0 }, clip: 8 })).toEqual({})

		const found = await sheetHost.query(
			{ type: "find", sheet: 1, text: "x", matchCase: false, wholeCell: false, lookIn: "values", limit: 10 },
			SIGNAL
		)

		expect(found).toEqual({ cells: Uint32Array.of(4, 2, 9, 0), more: false })
		expect(state.queries.find(query => query.name === "find")?.request).toMatchObject({ scope: { sheet: 1 } })
		expect(await sheetHost.query({ type: "shapes", sheet: 1 }, SIGNAL)).toEqual({
			shapes: [
				{ name: "Fill button", onAction: "[0]!Fill" },
				{ name: "Plain", onAction: "" }
			]
		})
		expect(await sheetHost.query({ type: "names" }, SIGNAL)).toEqual({ names: sheetHost.definedNames() })

		// The run ended: its copy's text is let go.
		await sheetHost.endGroup("commit")
		sheetHost.beginGroup(() => undefined)
		expect(await sheetHost.command({ type: "clipboard.paste", sheet: 1, at: { row: 0, col: 0 }, clip: 8 })).toBeInstanceOf(
			MacroBridgeRefusal
		)
	})

	it("reads the names again only when next needed after an edit that may rewrite them", async () => {
		const state = fake()
		const sheetHost = host(state)
		const reads = (): number => state.queries.filter(query => query.name === "names.list").length

		sheetHost.beginGroup(() => undefined)
		await sheetHost.previewReady()
		expect(reads()).toBe(1)

		await sheetHost.command({ type: "axis.delete", sheet: 1, axis: "rows", spans: [{ at: 0, count: 1 }] })
		await sheetHost.command({ type: "sheet.rename", sheet: 1, name: "Renamed" })
		expect(reads()).toBe(1)

		await sheetHost.previewReady()
		await sheetHost.previewReady()
		expect(reads()).toBe(2)
	})

	it("adds a sheet and answers its id, and selects on the sheet asked for", async () => {
		const state = fake()
		const sheetHost = host(state)

		sheetHost.beginGroup(() => undefined)
		expect(await sheetHost.command({ type: "sheet.add", name: "New" })).toEqual({ sheet: 3 })
		expect(sheetHost.extent(3)).toEqual({ rows: 0, cols: 0 })
		expect(sheetHost.select({ sheet: 9, ranges: [] })).toBeInstanceOf(MacroBridgeRefusal)
		expect(sheetHost.select({ sheet: 4, ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }] })).toEqual(
			new MacroBridgeRefusal(i18n.getFixedT(null, "preview")("previewOfficeMacroRefusedSheetHidden"))
		)
		expect(sheetHost.select({ sheet: 2, ranges: [{ startRow: 1, startCol: 1, endRow: 2, endCol: 2 }] })).toEqual({})
		expect(state.model.getSnapshot()).toMatchObject({ sheet: 2, selection: { active: { row: 1, col: 1 }, focus: { row: 2, col: 2 } } })
	})

	it("makes the active cell a macro names the grid's, and only one inside the selection", () => {
		const state = fake()
		const sheetHost = host(state)
		const ranges = [
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 },
			{ startRow: 3, startCol: 3, endRow: 4, endCol: 4 }
		]

		expect(sheetHost.select({ sheet: 1, ranges, active: { row: 4, col: 4 } })).toEqual({})
		expect(state.model.getSnapshot().selection).toMatchObject({ active: { row: 4, col: 4 }, ranges })
		expect(sheetHost.select({ sheet: 1, ranges, active: { row: 2, col: 2 } })).toEqual({})
		expect(state.model.getSnapshot().selection).toMatchObject({ active: { row: 0, col: 0 }, ranges })
	})

	it("shows a sheet as the user left it, and answers its selection, when a macro names no ranges", async () => {
		const model = await openGrid(
			await workbook([
				{ name: "One", rows: [["a"]] },
				{ name: "Two", rows: [["b"]] }
			]),
			"xlsx"
		)
		const sheetHost = new SheetMacroHost({ model, refusalText: refusal => refusal.reason })
		const ui = { msgbox: vi.fn(), inputbox: vi.fn(), status: vi.fn() }
		const bridge = new MacroBridge({ kind: "sheet", ui, sheet: sheetHost })
		const [one, two] = model.getSnapshot().sheets
		const range = { startRow: 2, startCol: 1, endRow: 4, endCol: 3 }

		if (one === undefined || two === undefined) throw new Error("no sheets")

		model.select({ active: { row: 3, col: 2 }, anchor: { row: 2, col: 1 }, focus: { row: 4, col: 3 }, ranges: [range] })

		// A sheet not shown yet, whose layout is still to come, then the first one again.
		expect(await bridge.serve({ op: "ui.select", sheet: two.id, ranges: [] }, SIGNAL)).toEqual({
			outcome: "ok",
			result: { ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }], active: { row: 0, col: 0 } }
		})
		expect(model.getSnapshot().sheet).toBe(two.id)
		expect(model.layout(two.id)).not.toBeNull()
		expect(await bridge.serve({ op: "ui.select", sheet: one.id, ranges: [] }, SIGNAL)).toEqual({
			outcome: "ok",
			result: { ranges: [range], active: { row: 3, col: 2 } }
		})
		expect(model.getSnapshot()).toMatchObject({ sheet: one.id, selection: { active: { row: 3, col: 2 }, ranges: [range] } })
		// The active cell a macro names goes with the ranges it does.
		expect(await bridge.serve({ op: "ui.select", sheet: one.id, ranges: [range], active: { row: 4, col: 1 } }, SIGNAL)).toEqual({
			outcome: "ok",
			result: {}
		})
		expect(model.getSnapshot().selection).toMatchObject({ active: { row: 4, col: 1 }, ranges: [range] })
	})

	it("leaves the sheet shown and each sheet's selection as they are when a macro pastes", async () => {
		const model = await openGrid(
			await workbook([
				{ name: "One", rows: [["a", "b"]] },
				{ name: "Two", rows: [["c"]] }
			]),
			"xlsx"
		)
		const sheetHost = new SheetMacroHost({ model, refusalText: refusal => refusal.reason })
		const ui = { msgbox: vi.fn(), inputbox: vi.fn(), status: vi.fn() }
		const bridge = new MacroBridge({ kind: "sheet", ui, sheet: sheetHost })
		const [one, two] = model.getSnapshot().sheets
		const range = { startRow: 4, startCol: 1, endRow: 4, endCol: 1 }

		if (one === undefined || two === undefined) throw new Error("no sheets")

		model.setSheet(two.id)
		model.select({ active: { row: 4, col: 1 }, anchor: { row: 4, col: 1 }, focus: { row: 4, col: 1 }, ranges: [range] })
		model.setSheet(one.id)
		sheetHost.beginGroup(() => undefined)

		const copied = await bridge.serve(
			{ op: "sheet.query", query: { type: "copy", sheet: one.id, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 } } },
			SIGNAL
		)
		const { clip } = (copied as { result: { clip: number } }).result
		const paste = { type: "clipboard.paste", sheet: two.id, at: { row: 2, col: 2 }, clip }

		expect(await bridge.serve({ op: "sheet.command", command: paste }, SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(model.getSnapshot().sheet).toBe(one.id)
		expect(await bridge.serve({ op: "ui.select", sheet: two.id, ranges: [] }, SIGNAL)).toEqual({
			outcome: "ok",
			result: { ranges: [range], active: { row: 4, col: 1 } }
		})

		const pasted = await sessionOf(model).query("copy", {
			sheet: two.id,
			range: { startRow: 2, startCol: 2, endRow: 2, endCol: 3 },
			cut: false
		})

		expect("text" in pasted ? pasted.text : "").toBe("a\tb")
	})

	it("shows a sheet a macro adds, and the user's again when the run is taken back", async () => {
		const model = await openGrid(
			await workbook([
				{ name: "One", rows: [["x"]] },
				{ name: "Two", rows: [["a", "b"]] }
			]),
			"xlsx"
		)
		const sheetHost = new SheetMacroHost({ model, refusalText: refusal => refusal.reason })
		const ui = { msgbox: vi.fn(), inputbox: vi.fn(), status: vi.fn() }
		const bridge = new MacroBridge({ kind: "sheet", ui, sheet: sheetHost })
		const two = model.getSnapshot().sheets[1]

		if (two === undefined) throw new Error("no sheet")

		// Copy, Sheets.Add After:=ActiveSheet, Paste, as the recorder writes them.
		const run = async (): Promise<number> => {
			sheetHost.beginGroup(() => undefined)

			const copied = await bridge.serve(
				{ op: "sheet.query", query: { type: "copy", sheet: two.id, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 } } },
				SIGNAL
			)
			const { clip } = (copied as { result: { clip: number } }).result
			const added = await bridge.serve({ op: "sheet.command", command: { type: "sheet.add", index: 2 } }, SIGNAL)
			const { sheet } = (added as { result: { sheet: number } }).result

			expect(model.getSnapshot().sheet).toBe(sheet)

			const paste = { type: "clipboard.paste", sheet, at: { row: 0, col: 0 }, clip }

			expect(await bridge.serve({ op: "sheet.command", command: paste }, SIGNAL)).toMatchObject({ outcome: "ok" })

			return sheet
		}

		model.setSheet(two.id)
		await run()
		await sheetHost.endGroup("rollback")
		expect(model.getSnapshot().sheets).toHaveLength(2)
		expect(model.getSnapshot().sheet).toBe(two.id)

		const adapter = sheetMacroAdapter({
			host: sheetHost,
			model,
			fileName: () => "Budget.xlsm",
			workbookCodeName: undefined,
			pauseAutosave: vi.fn(),
			resumeAutosave: vi.fn(),
			setChromeInert: vi.fn(),
			focusDocument: vi.fn(),
			save: () => Promise.resolve()
		})
		const sheet = await run()

		expect(await adapter.endGroup("commit")).toBe("changed")
		expect(model.getSnapshot().sheet).toBe(sheet)
		// The next run starts on it.
		expect(adapter.init(undefined)).toMatchObject({ sheet: { active: sheet } })
		await adapter.undoRun()
		expect(model.getSnapshot().sheets).toHaveLength(2)
		expect(model.getSnapshot().sheet).toBe(two.id)
	})

	it("takes a sort key in any row of the sheet", async () => {
		const state = fake()
		const sheetHost = host(state)
		const ui = { msgbox: vi.fn(), inputbox: vi.fn(), status: vi.fn() }
		const bridge = new MacroBridge({ kind: "sheet", ui, sheet: sheetHost })
		const command = {
			type: "sort.apply",
			sheet: 1,
			range: { startRow: 19_999, startCol: 0, endRow: 20_001, endCol: 3 },
			orientation: "cols",
			header: false,
			caseSensitive: false,
			keys: [{ index: 20_000, descending: false }]
		}

		sheetHost.beginGroup(() => undefined)
		expect(await bridge.serve({ op: "sheet.command", command }, SIGNAL)).toMatchObject({ outcome: "ok" })
		expect(state.commands).toEqual([command])
	})

	it("serves a macro's calls through the bridge only once the run's reads are current", async () => {
		const state = fake()
		const sheetHost = host(state)
		const ui = { msgbox: vi.fn(), inputbox: vi.fn(), status: vi.fn() }
		const bridge = new MacroBridge({ kind: "sheet", ui, sheet: sheetHost })

		sheetHost.beginGroup(() => undefined)

		const reply = await bridge.serve({ op: "sheet.list" }, SIGNAL)

		expect(state.groups).toEqual(["begin"])
		// Each sheet with its codeName, read once for the run.
		expect(reply).toMatchObject({
			outcome: "ok",
			result: {
				active: 1,
				sheets: [
					{ id: 1, name: "Data", codeName: "Sheet1" },
					{ id: 2, name: "Other" },
					{ id: 4, name: "Machinery" }
				]
			}
		})
		expect((reply as { result: { sheets: object[] } }).result.sheets[1]).not.toHaveProperty("codeName")
		await bridge.serve({ op: "sheet.list" }, SIGNAL)
		expect(state.queries.map(query => query.name)).toEqual(["codeNames"])
		state.queries.length = 0

		// A formula preview is costed only once the names and extents are read.
		await bridge.serve({ op: "sheet.query", query: { type: "formulaPreview", sheet: 1, formula: "=SUM(Secret)" } }, SIGNAL)
		expect(state.queries.map(query => query.name)).toEqual(["names.list", "extents", "formulaPreview"])
	})
})

describe("the workbook's run adapter", () => {
	function adapter(state: Fake, run = new SheetMacroRun(), focusDocument = (): void => undefined, digitPx?: number) {
		return sheetMacroAdapter({
			host: host(state),
			model: state.model,
			fileName: () => "Budget.xlsm",
			workbookCodeName: "ThisWorkbook",
			digitPx,
			pauseAutosave: () => {
				run.pause()
			},
			resumeAutosave: () => {
				run.resume()
			},
			setChromeInert: inert => {
				run.setRunning(inert)
			},
			focusDocument,
			save: () => Promise.resolve()
		})
	}

	it("starts a run with the selection, the file's name and the clicked shape", () => {
		const state = fake()

		expect(adapter(state).init("Fill button")).toEqual({
			host: "sheet",
			caller: "Fill button",
			workbookName: "Budget.xlsm",
			workbookCodeName: "ThisWorkbook",
			sheet: { active: 1, selection: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }], activeCell: { row: 0, col: 0 } }
		})
	})

	it("starts a run with the workbook's digit width when it is not the default font's", () => {
		expect(adapter(fake(), undefined, undefined, 8).init(undefined).sheet).toMatchObject({ active: 1, digitPx: 8 })
	})

	it("focuses the cells through the view", () => {
		const focusDocument = vi.fn()

		adapter(fake(), undefined, focusDocument).focusDocument?.()
		expect(focusDocument).toHaveBeenCalledTimes(1)
	})

	it("undoes the run's step, and refuses once the workbook was edited after the run", async () => {
		const state = fake()
		const first = adapter(state)

		first.beginGroup(() => undefined)
		expect(await first.endGroup("commit")).toBe("changed")
		await first.undoRun()
		expect(state.undo).toHaveBeenCalledTimes(1)

		const second = adapter(state)

		second.beginGroup(() => undefined)
		await second.endGroup("commit")
		state.version++
		await expect(second.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(state.undo).toHaveBeenCalledTimes(1)
	})
})

describe("[Undo run] after the grid's own undo", () => {
	// A workbook the user edited (B1), then a run on it (A1).
	async function afterRun(file: "csv" | "xlsx" = "csv") {
		const model = await openGrid(
			file === "csv" ? new TextEncoder().encode("a,b\n") : await workbook([{ name: "One", rows: [["a", "b"]] }]),
			file
		)
		const sheet = model.getSnapshot().sheet
		const set = async (col: number, input: string): Promise<void> => {
			const cells = { rows: Uint32Array.of(0), cols: Uint16Array.of(col), inputs: [input] }

			expect((await model.command({ type: "cells.set", sheet, cells })).ok).toBe(true)
		}
		const text = async (): Promise<string> => {
			const result = await sessionOf(model).query("copy", {
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
				cut: false
			})

			return "text" in result ? result.text.trim() : ""
		}
		const run = sheetMacroAdapter({
			host: new SheetMacroHost({ model, refusalText: refusal => refusal.reason }),
			model,
			fileName: () => "Budget.xlsm",
			workbookCodeName: undefined,
			pauseAutosave: () => undefined,
			resumeAutosave: () => undefined,
			setChromeInert: () => undefined,
			focusDocument: () => undefined,
			save: () => Promise.resolve()
		})

		await set(1, "user")
		run.beginGroup(() => undefined)

		if (run.kind !== "sheet") throw new Error("not the sheet adapter")

		await run.sheet.ready?.(SIGNAL)
		await set(0, "macro")
		await set(0, "macro 2")
		expect(await run.endGroup("commit")).toBe("changed")
		expect(await text()).toBe("macro 2\tuser")

		return { model, set, text, run }
	}

	it("resolves without a second undo once the run was undone", async () => {
		const { model, text, run } = await afterRun()

		await model.undo()
		expect(await text()).toBe("a\tuser")

		const undo = vi.spyOn(model, "undo")

		await run.undoRun()
		expect(undo).not.toHaveBeenCalled()
		expect(await text()).toBe("a\tuser")
		await expect(run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
	})

	it("resolves without a second undo once the grid fitted rows after the run's undo", async () => {
		const { model, text, run } = await afterRun("xlsx")
		const { sheet, state } = model.getSnapshot()
		const fit = {
			type: "axis.fit",
			sheet,
			rows: Uint32Array.of(0),
			heights: Float32Array.of(57),
			tiles: Uint32Array.of(0, 0)
		} as const

		await model.undo()
		expect((await model.command(fit)).ok).toBe(true)
		// A step of its own, so the run cannot be redone.
		expect(model.getSnapshot().state.version).toBe(state.version + 2)
		expect(model.getSnapshot().state.canRedo).toBe(false)

		const undo = vi.spyOn(model, "undo")

		await run.undoRun()
		expect(undo).not.toHaveBeenCalled()
		expect(await text()).toBe("a\tuser")

		const edited = await afterRun("xlsx")

		await edited.model.undo()
		await edited.model.command(fit)
		await edited.set(1, "later")
		await expect(edited.run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await edited.text()).toBe("a\tlater")
	})

	it("takes back a run an undo and a redo put on top again", async () => {
		const { model, text, run } = await afterRun()

		await model.undo()
		await model.redo()
		expect(await text()).toBe("macro 2\tuser")
		await run.undoRun()
		expect(await text()).toBe("a\tuser")
		await expect(run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await text()).toBe("a\tuser")
	})

	it("refuses, leaving the edit, after an edit made since the run or since its undo", async () => {
		const edited = await afterRun()

		await edited.set(1, "later")
		await expect(edited.run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await edited.text()).toBe("macro 2\tlater")

		const undone = await afterRun()

		await undone.model.undo()
		await undone.set(1, "later")
		await expect(undone.run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await undone.text()).toBe("a\tlater")
	})

	// A group of the user's own (Goal Seek, a filter by the cell).
	async function ownGroup({ model, set }: Awaited<ReturnType<typeof afterRun>>): Promise<void> {
		expect((await model.group("begin")).ok).toBe(true)
		await set(1, "own")
		expect((await model.group("commit")).ok).toBe(true)
	}

	it("refuses after a history group of the user's, also once that group was undone", async () => {
		const grouped = await afterRun()

		await ownGroup(grouped)
		await expect(grouped.run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await grouped.text()).toBe("macro 2\town")

		const undone = await afterRun()

		await ownGroup(undone)
		await undone.model.undo()
		await expect(undone.run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await undone.text()).toBe("macro 2\tuser")
	})

	it("waits for an undo or an edit on its way before it decides", async () => {
		const undoing = await afterRun()
		const undo = undoing.model.undo()

		await undoing.run.undoRun()
		await undo
		expect(await undoing.text()).toBe("a\tuser")

		const editing = await afterRun()
		const edit = editing.set(1, "later")

		await expect(editing.run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		await edit
		expect(await editing.text()).toBe("macro 2\tlater")

		// An edit made while it waits counts too.
		const waiting = await afterRun()
		const again = waiting.model.undo().then(() => waiting.model.redo())
		const answer = waiting.run.undoRun()
		const late = waiting.set(1, "late")

		await expect(answer).rejects.toBeInstanceOf(SheetMacroUndoError)
		await Promise.all([again, late])
		expect(await waiting.text()).toContain("late")
	})

	it("refuses while a step before the run is undone too", async () => {
		const { model, text, run } = await afterRun()

		await model.undo()
		await model.undo()
		// Nothing left to undo: no step.
		await model.undo()
		await expect(run.undoRun()).rejects.toBeInstanceOf(SheetMacroUndoError)
		expect(await text()).toBe("a\tb")

		await model.redo()
		await run.undoRun()
		expect(await text()).toBe("a\tuser")
	})
})
