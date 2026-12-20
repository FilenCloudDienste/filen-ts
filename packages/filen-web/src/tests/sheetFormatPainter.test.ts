// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import type { SheetCommand, SheetId, SheetRange } from "@filen/office/core/sheet"
import { createSheetGrid, type SheetGridModel } from "@filen/office/react/sheet"
import {
	SheetFormatPainter,
	painterEscape,
	usePainterState,
	useSheetFormatPainter,
	type SheetPainterHost
} from "@/features/spreadsheet/clipboard/sheetFormatPainter"

// The grid's Format Painter: a click picks up the selection's formats, the next selection let go takes them as
// Paste Special's formats; a double click keeps it on; Esc, a cancel or an ended copy border turns it off.

afterEach(() => {
	cleanup()
})

function range(startRow: number, startCol: number, endRow = startRow, endCol = startCol): SheetRange {
	return { startRow, startCol, endRow, endCol }
}

function fakeHost(): SheetPainterHost & {
	selected: { sheet: SheetId; ranges: SheetRange[] }
	shown: number | undefined
	ran: SheetCommand[]
	copies: number
	refuse: boolean
	editing: boolean
	end(): void
} {
	const listeners = new Set<() => void>()
	const host = {
		selected: { sheet: 1, ranges: [range(0, 0)] },
		shown: undefined as number | undefined,
		ran: [] as SheetCommand[],
		copies: 0,
		refuse: false,
		editing: false,
		entryOpen() {
			return host.editing
		},
		selection() {
			const last = host.selected.ranges[host.selected.ranges.length - 1]

			return last === undefined ? null : { sheet: host.selected.sheet, range: last, ranges: host.selected.ranges.length }
		},
		copy(_sheet: SheetId, _picked: SheetRange) {
			host.copies++

			return Promise.resolve(host.refuse ? null : host.copies)
		},
		showClip(clip: number) {
			host.shown = clip
			host.end()
		},
		shownClip() {
			return host.shown
		},
		hideClip() {
			host.shown = undefined
			host.end()
		},
		// The border changed under the painter (a copy, an edit, undo, Esc).
		end() {
			for (const listener of listeners) listener()
		},
		onClip(listener: () => void) {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		},
		run(command: SheetCommand) {
			host.ran.push(command)
		}
	}

	return host
}

describe("SheetFormatPainter", () => {
	it("paints the next selection with the picked-up formats once, then turns off", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)
		const seen: string[] = []

		painter.subscribe(() => {
			seen.push(painter.getSnapshot())
		})

		expect(await painter.copy(false)).toBe("done")
		expect(painter.getSnapshot()).toBe("once")
		expect(host.shown).toBe(1)

		host.selected = { sheet: 1, ranges: [range(4, 2, 7, 3)] }

		expect(painter.paint()).toBe(true)
		expect(host.ran).toEqual([
			{
				type: "clipboard.paste",
				sheet: 1,
				at: { row: 4, col: 2 },
				clip: 1,
				target: range(4, 2, 7, 3),
				special: { paste: "formats", operation: "none", skipBlanks: false, transpose: false }
			}
		])
		expect(painter.getSnapshot()).toBe("off")
		expect(host.shown).toBeUndefined()
		expect(seen).toEqual(["once", "off"])
		// Off: a selection is a selection again.
		expect(painter.paint()).toBe(false)
		expect(host.ran).toHaveLength(1)
	})

	it("pastes at a single cell without a paste area, and keeps painting while sticky", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)

		await painter.copy(true)
		host.selected = { sheet: 1, ranges: [range(9, 9)] }
		painter.paint()
		host.selected = { sheet: 2, ranges: [range(0, 0, 0, 4)] }
		painter.paint()

		expect(painter.getSnapshot()).toBe("sticky")
		expect(host.ran[0]).not.toHaveProperty("target")
		expect(host.ran[1]).toMatchObject({ sheet: 2, at: { row: 0, col: 0 }, target: range(0, 0, 0, 4) })

		painter.cancel()

		expect(painter.getSnapshot()).toBe("off")
		expect(host.shown).toBeUndefined()
	})

	it("turns off as soon as its copy's border ends while its state is shown", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)
		const seen: string[] = []
		const unsubscribe = painter.subscribe(() => {
			seen.push(painter.getSnapshot())
		})

		await painter.copy(true)
		// Another copy's border.
		host.shown = 7
		host.end()

		expect(painter.getSnapshot()).toBe("off")
		expect(seen).toEqual(["sticky", "off"])

		unsubscribe()
		await painter.copy(false)
		host.shown = undefined
		host.end()

		// Unheard: paint() finds the border gone itself.
		expect(painter.getSnapshot()).toBe("once")
		expect(painter.paint()).toBe(false)
		expect(painter.getSnapshot()).toBe("off")
	})

	it("turns off when its copy's border ended (a new copy, an edit, Esc)", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)

		await painter.copy(true)
		host.shown = undefined

		expect(painter.paint()).toBe(false)
		expect(painter.getSnapshot()).toBe("off")
		expect(host.ran).toHaveLength(0)
	})

	it("paints nothing while an entry is open, and stays on for the next selection", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)

		await painter.copy(false)
		host.editing = true
		host.selected = { sheet: 1, ranges: [range(3, 3)] }

		expect(painter.paint()).toBe(false)
		expect(host.ran).toHaveLength(0)
		expect(painter.getSnapshot()).toBe("once")

		host.editing = false

		expect(painter.paint()).toBe(true)
		expect(host.ran).toHaveLength(1)
		expect(painter.getSnapshot()).toBe("off")
	})

	it("takes Esc while on, so the view around the grid does not hear it, and leaves it alone while off", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)
		const escape = (init: KeyboardEventInit = {}): KeyboardEvent =>
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init })

		const idle = escape()

		expect(painterEscape(painter, idle)).toBe(false)
		expect(idle.defaultPrevented).toBe(false)

		await painter.copy(true)

		const shifted = escape({ shiftKey: true })

		expect(painterEscape(painter, shifted)).toBe(false)
		expect(shifted.defaultPrevented).toBe(false)

		const taken = escape()
		let heard = false
		const hear = (): void => {
			heard = true
		}

		document.body.addEventListener("keydown", hear)

		const target = document.body.appendChild(document.createElement("div"))

		target.addEventListener("keydown", event => {
			painterEscape(painter, event)
		})
		target.dispatchEvent(taken)

		expect(taken.defaultPrevented).toBe(true)
		expect(heard).toBe(false)
		expect(painter.getSnapshot()).toBe("off")
		expect(host.shown).toBeUndefined()
		document.body.removeEventListener("keydown", hear)
		target.remove()
	})

	it("stays off when the copy is refused, and drops a copy answered after a cancel", async () => {
		const host = fakeHost()
		const painter = new SheetFormatPainter(host)

		host.refuse = true

		expect(await painter.copy(false)).toBe("tooLarge")
		expect(painter.getSnapshot()).toBe("off")

		host.refuse = false

		const pending = painter.copy(false)

		painter.cancel()
		await pending

		expect(painter.getSnapshot()).toBe("off")
		expect(host.shown).toBeUndefined()
	})
})

async function workbook(): Promise<SheetGridModel> {
	const bytes = await writeXlsx({
		sheets: [
			{
				name: "Data",
				rows: [
					[0.5, 1],
					[2, 3],
					[4, 5]
				]
			}
		]
	})
	const result = await inThreadSheetHost().open(bytes, { kind: "xlsx" }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	await result.session.intent()

	return createSheetGrid(result)
}

function selectRange(model: SheetGridModel, picked: SheetRange): void {
	act(() => {
		model.select({
			active: { row: picked.startRow, col: picked.startCol },
			anchor: { row: picked.startRow, col: picked.startCol },
			focus: { row: picked.endRow, col: picked.endCol },
			ranges: [picked]
		})
	})
}

describe("SheetFormatPainter on a workbook's grid", () => {
	it("stays on over its own pastes while sticky, and goes off at once on an edit, undo or Esc", async () => {
		const model = await workbook()
		const { result } = renderHook(() => {
			const painter = useSheetFormatPainter(model)

			return { painter, state: usePainterState(painter) }
		})
		const sheet = model.getSnapshot().sheet

		await act(() => model.command({ type: "format.apply", sheet, ranges: [range(0, 0)], patch: { numFmt: "0.00%" } }))
		selectRange(model, range(0, 0))
		await act(() => result.current.painter.copy(true))

		expect(result.current.state).toBe("sticky")

		const steps = model.getSnapshot().state.version

		const clip = model.clipMark()?.id

		selectRange(model, range(1, 1, 2, 1))
		act(() => {
			result.current.painter.paint()
		})
		await waitFor(() => {
			expect(model.getSnapshot().state.version).toBeGreaterThan(steps)
		})

		// The painted cells took the format from the session's held copy, no text of it sent back.
		expect((await model.session.query("cell", { sheet, row: 2, col: 1 })).numFmt).toBe("0.00%")

		// A paste of the painter's own copy keeps its border.
		expect(model.clipMark()?.id).toBe(clip)
		expect(result.current.state).toBe("sticky")

		// An edit ends the border, and the painter with it.
		await act(() => model.command({ type: "format.apply", sheet, ranges: [range(0, 1)], patch: { bold: true } }))

		expect(model.clipMark()).toBeNull()
		expect(result.current.state).toBe("off")

		selectRange(model, range(0, 0))
		await act(() => result.current.painter.copy(true))
		expect(result.current.state).toBe("sticky")

		await act(() => model.undo())
		expect(result.current.state).toBe("off")

		await act(() => result.current.painter.copy(false))
		expect(result.current.state).toBe("once")

		act(() => {
			model.cancelClip()
		})
		expect(result.current.state).toBe("off")
	})
})
