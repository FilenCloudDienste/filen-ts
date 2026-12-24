import { describe, expect, it } from "vitest"
import type { SheetCommandResult, SheetEditApi, SheetKind, SheetSummary } from "../core/sheet/protocol"
import { SheetGridModel, groupOf, type SheetGridSnapshot } from "../react/sheet/model"
import { TextMeasurer } from "../react/sheet/paint/text"
import { RecordingCanvas } from "./sheetGridCanvas"
import { BASIC, buildFixture, cells, openFixture } from "./sheetSessionFixtures"
import { STYLES } from "./xlsxWriteFixtures"

function summary(id: number, kind: SheetKind, state: SheetSummary["state"] = "visible"): SheetSummary {
	return { id, name: `S${String(id)}`, state, kind, ready: true }
}

describe("sheet groups", () => {
	it("hold only visible worksheets: chart, dialog and macro sheets have no cells to edit", () => {
		const sheets = [
			summary(1, "worksheet"),
			summary(2, "chartsheet"),
			summary(3, "worksheet"),
			summary(4, "dialogsheet"),
			summary(5, "macrosheet"),
			summary(6, "worksheet", "hidden")
		]

		expect(groupOf(sheets, [1, 2, 3, 4, 5, 6])).toEqual([1, 3])
		expect(groupOf(sheets, [1, 2])).toEqual([])
	})

	it("count a command's edit in the snapshot its change makes, not one of its own", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		let previous = model.getSnapshot()
		// The snapshot fields each update changed, of the updates that counted an edit.
		const counted: (keyof SheetGridSnapshot)[][] = []
		const unsubscribe = model.subscribe(() => {
			const next = model.getSnapshot()
			const changed = (Object.keys(next) as (keyof SheetGridSnapshot)[]).filter(key => next[key] !== previous[key])

			if (changed.includes("edits")) counted.push(changed)

			previous = next
		})

		expect((await model.command({ type: "cells.set", sheet: info.activeSheet, cells: cells([[0, 0, "x"]]) })).ok).toBe(true)
		expect((await model.undo()).ok).toBe(true)
		expect((await model.redo()).ok).toBe(true)
		expect(model.getSnapshot().edits).toBe(3)
		expect(counted).toHaveLength(3)

		for (const changed of counted) expect(changed).toContain("state")

		unsubscribe()
		session.close()
	})
})

describe("the last history group's step", () => {
	it("is followed through undos and redos until something else is done, not through results that arrive", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		const set = (input: string) => model.command({ type: "cells.set", sheet: info.activeSheet, cells: cells([[0, 0, input]]) })

		await set("before")
		expect(model.groupStep()).toBeNull()
		await model.group("begin")
		await set("in the group")
		expect(model.groupStep()).toBeNull()
		await model.group("commit")
		expect(model.groupStep()).toEqual({ id: 1, applied: true })

		// Nothing to redo: no step.
		await model.redo()
		expect(model.groupStep()).toEqual({ id: 1, applied: true })

		// Recalculated results make a new version, not a step.
		const { state } = model.getSnapshot()

		model.handleEvent({
			type: "change",
			change: { state: { ...state, version: state.version + 1 }, patches: [], invalidated: [], layouts: [] }
		})
		expect(model.groupStep()).toEqual({ id: 1, applied: true })

		await model.undo()
		expect(model.groupStep()).toEqual({ id: 1, applied: false })
		await model.undo()
		// Nothing left to undo: no step.
		await model.undo()
		expect(model.groupStep()).toBeNull()
		await model.redo()
		expect(model.groupStep()).toEqual({ id: 1, applied: false })
		await model.redo()
		expect(model.groupStep()).toEqual({ id: 1, applied: true })

		await model.undo()
		await set("after")
		expect(model.groupStep()).toBeNull()
		await model.undo()
		expect(model.groupStep()).toBeNull()

		// Another group's step has an id of its own.
		await model.group("begin")
		await set("another group")
		await model.group("commit")
		expect(model.groupStep()).toEqual({ id: 2, applied: true })

		// A group that changed nothing, or was rolled back, left no step.
		await model.group("begin")
		await model.group("commit")
		expect(model.groupStep()).toBeNull()
		await model.group("begin")
		await set("rolled back")
		await model.group("rollback")
		expect(model.groupStep()).toBeNull()
		session.close()
	})

	// A1 wraps over two lines, in a row saved taller than the grid measures them.
	const WRAPPED = buildFixture({
		sheets: [
			{
				name: "One",
				body: '<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1" ht="45"><c r="A1" s="2" t="inlineStr"><is><t>wrapped words</t></is></c></row></sheetData>'
			}
		],
		styles: STYLES.replace('<cellXfs count="2">', '<cellXfs count="3">').replace(
			"</cellXfs>",
			'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1"/></xf></cellXfs>'
		)
	})

	async function openWrapped() {
		const { session, info } = await openFixture(WRAPPED)
		const model = new SheetGridModel({ source: session, edit: session, info })
		const set = (col: number, input: string) =>
			model.command({ type: "cells.set", sheet: info.activeSheet, cells: cells([[0, col, input]]) })
		// The row fits sent by the grid itself, a moment after a change.
		const fitted = async (): Promise<number> => {
			const before = sent.filter(type => type === "axis.fit").length

			for (let k = 0; k < 5; k++) await new Promise(resolve => setTimeout(resolve, 0))

			await model.answered()

			return sent.filter(type => type === "axis.fit").length - before
		}
		const sent: string[] = []
		const command = session.command.bind(session)

		session.command = next => {
			sent.push(next.type)

			return command(next)
		}
		model.measureWith({ measurer: () => new TextMeasurer(new RecordingCanvas()), font: () => "sans-serif" })
		model.need(info.activeSheet, [0, 0])
		await expect.poll(() => [...model.tiles.keys()].length).toBeGreaterThan(0)

		return { model, session, set, fitted }
	}

	it("stays undone through the grid's own row fit, and not through an edit after it", async () => {
		const { model, session, set, fitted } = await openWrapped()

		await model.group("begin")
		await set(0, "macro text")
		await fitted()
		await model.group("commit")
		expect(model.groupStep()).toEqual({ id: 1, applied: true })

		await model.undo()

		const { version } = model.getSnapshot().state

		expect(await fitted()).toBe(1)
		// The fit made a step of its own.
		expect(model.getSnapshot().state.version).toBeGreaterThan(version)
		expect(model.getSnapshot().state.canRedo).toBe(false)
		expect(model.groupStep()).toEqual({ id: 1, applied: false })

		// Nothing to redo: the group's step never counts as applied again.
		await model.redo()
		expect(model.groupStep()).toEqual({ id: 1, applied: false })

		await set(3, "later")
		expect(model.groupStep()).toBeNull()
		session.close()
	})

	it("is not on top once a row fit landed after it", async () => {
		const { model, session, set, fitted } = await openWrapped()

		await model.group("begin")
		await set(0, "macro text")
		await model.group("commit")
		expect(model.groupStep()).toEqual({ id: 1, applied: true })
		expect(await fitted()).toBe(1)
		expect(model.groupStep()).toBeNull()
		session.close()
	})

	it("is given up when a later change arrives before the answer of an edit, an undo or a redo", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		let overtake = false
		// A change the session makes right after the call, delivered before the call's answer.
		const overtaken = async (call: Promise<SheetCommandResult>): Promise<SheetCommandResult> => {
			const result = await call

			if (overtake && result.ok) {
				const { state } = result.change

				model.handleEvent({
					type: "change",
					change: { state: { ...state, version: state.version + 1 }, patches: [], invalidated: [], layouts: [] }
				})
			}

			return result
		}
		const edit: SheetEditApi = {
			intent: () => session.intent(),
			command: command => overtaken(session.command(command)),
			undo: () => overtaken(session.undo()),
			redo: () => overtaken(session.redo()),
			group: action => session.group(action)
		}
		const model: SheetGridModel = new SheetGridModel({ source: session, edit, info })
		const set = (input: string) => model.command({ type: "cells.set", sheet: info.activeSheet, cells: cells([[0, 0, input]]) })
		const group = async (): Promise<void> => {
			overtake = false
			await model.group("begin")
			await set("in the group")
			await model.group("commit")
			expect(model.groupStep()?.applied).toBe(true)
		}

		await group()
		overtake = true
		await set("later")
		expect(model.groupStep()).toBeNull()

		await group()
		overtake = true
		await model.undo()
		expect(model.groupStep()).toBeNull()

		await group()
		await model.undo()
		expect(model.groupStep()?.applied).toBe(false)
		overtake = true
		await model.redo()
		expect(model.groupStep()).toBeNull()
		session.close()
	})
})
