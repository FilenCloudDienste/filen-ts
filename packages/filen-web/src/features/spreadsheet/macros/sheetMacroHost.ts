import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetCommand,
	type SheetCommandResult,
	type SheetId,
	type SheetRange,
	type SheetRefusal
} from "@filen/office/core/sheet"
import type {
	MacroCallResult,
	MacroNameInfo,
	MacroReadReply,
	MacroReadWhat,
	MacroRunInit,
	MacroSheetCommand,
	MacroSheetQuery,
	MacroSheetQueryResults,
	MacroSheetQueryType,
	MacroTypedCells
} from "@filen/office/core/macros/bridge/protocol"
import type { SheetGridModel } from "@filen/office/react/sheet"
import {
	MacroBridgeRefusal,
	macroRefusal,
	type MacroBridgeAnswer,
	type MacroBridgeSheet,
	type MacroDefinedName,
	type MacroSheetBridgeHost,
	type MacroSheetExtent,
	withoutCells
} from "@/features/office/macros/bridge"
import type { MacroGroupEnd, MacroHostAdapter } from "@/features/office/macros/runController"
import { axisSpanSize } from "@/features/spreadsheet/macros/sheetMacros.logic"
import { log } from "@/lib/log"

// The workbook's side of a macro run: the bridge's primitive operations on the one open session, and the run
// controller's adapter around them.
//
// - Every write goes through the grid's own command path (SheetGridModel.command), so the session's gates (read-only,
//   protection, the proof, macro sheets) refuse a macro's edit exactly as a user's; a refusal is VBA error 1004 with the
//   reason the app shows a user. A view the user may not edit (the grid's read-only flag: a file shared read-only, one
//   renamed to another format) is refused here, as the session is never told of it. Reads go through the session's block read and queries.
// - A run is one history group: opened before the first write can reach the session, closed as one undo step (or
//   rolled back) at the end. A write the group refuses as past the history budget stops the run; the controller rolls
//   it back. If the group does not open, every write is refused, so nothing changes outside one.
// - The sheets' used extents and the defined names (hidden ones too) are read once a run first costs a formula preview
//   (previewReady), as the bridge costs it from them synchronously; the run's own edits keep them up to date, or have
//   them read again when they cannot tell how they changed.

export interface SheetMacroHostOptions {
	readonly model: SheetGridModel
	// A refusal in the words the app shows a user.
	readonly refusalText: (refusal: SheetRefusal) => string
}

function refused(reason: string): MacroBridgeRefusal {
	return new MacroBridgeRefusal(reason)
}

// A refusal of a write for some of its cells, not for the write as such: the others can be written alone.
function cellRefusal(refusal: SheetRefusal): boolean {
	switch (refusal.reason) {
		case "protectedSheet":
		case "formula":
		case "tableHeader":
		case "arrayFormula":
			return true
		case "tooLarge":
			return refusal.detail === "number" || refusal.detail === "text" || refusal.detail === "formula"
		case "unsupported":
			return refusal.detail === "values"
		default:
			return false
	}
}

function grown(extent: MacroSheetExtent | undefined, rows: number, cols: number): MacroSheetExtent {
	return { rows: Math.max(extent?.rows ?? 0, rows), cols: Math.max(extent?.cols ?? 0, cols) }
}

export class SheetMacroHost implements MacroSheetBridgeHost {
	private readonly model: SheetGridModel
	private readonly refusalText: (refusal: SheetRefusal) => string
	private names: readonly MacroNameInfo[] = []
	// The names' read for this run, null until asked for or once an edit may have rewritten them.
	private namesRead: Promise<void> | null = null
	private readonly extents = new Map<SheetId, MacroSheetExtent>()
	// The extents' read for this run, null until asked for or once an edit grew them by an unknown amount.
	private extentsRead: Promise<void> | null = null
	// The sheets' codeNames, read once a run first lists the sheets; null until then.
	private codeNames: Promise<ReadonlyMap<SheetId, string>> | null = null
	// The run's latest copy and its text: the session holds only its latest copy, so a paste of an earlier one is refused.
	private clip: { readonly id: number; readonly text: string } | null = null
	// The run's history group, opened once the run's reads are current: resolves whether it opened. null outside a run.
	private group: Promise<boolean> | null = null
	private overflow: (() => void) | null = null
	// The sheet the grid showed as the last run began.
	private startSheet: SheetId | null = null

	public constructor(options: SheetMacroHostOptions) {
		this.model = options.model
		this.refusalText = options.refusalText
	}

	// As a run starts: the edit intent (the session proves the file once).
	private async prepare(): Promise<void> {
		await this.model.intent().catch(() => undefined)
	}

	private currentNames(): Promise<void> {
		this.namesRead ??= this.readNames()

		return this.namesRead
	}

	private currentExtents(): Promise<void> {
		this.extentsRead ??= this.readExtents()

		return this.extentsRead
	}

	private async readExtents(): Promise<void> {
		try {
			for (const entry of await this.model.session.query("extents", {})) {
				this.extents.set(entry.sheet, grown(this.extents.get(entry.sheet), entry.rows, entry.cols))
			}
		} catch (e) {
			log.warn("macroSheet", "the sheets' extents could not be read for a macro run", e)
		}
	}

	private async readNames(): Promise<void> {
		try {
			const names = await this.model.session.query("names.list", { hidden: true })

			this.names = names.map(entry => ({
				name: entry.name,
				refersTo: `=${entry.formula}`,
				visible: entry.hidden !== true,
				...(entry.sheet === null ? {} : { sheet: entry.sheet })
			}))
		} catch (e) {
			log.warn("macroSheet", "the defined names could not be read for a macro run", e)
			this.names = []
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// The history group

	// The run starts. Sheets grouped on the tabs are ungrouped: a macro's edit names its own sheet, never a group.
	public beginGroup(overflow: () => void): void {
		const model = this.model

		this.overflow = overflow
		this.startSheet = model.getSnapshot().sheet
		this.clip = null
		this.names = []
		this.namesRead = null
		this.extents.clear()
		this.extentsRead = null
		this.codeNames = null

		if (model.getSnapshot().group.length > 1) {
			model.setGroup([])
		}

		// Nothing opens in a view the user may not edit: every write is refused.
		if (model.getSnapshot().readOnly) {
			this.group = Promise.resolve(false)

			return
		}

		this.group = this.prepare()
			.then(() => model.group("begin"))
			.then(
				result => {
					if (!result.ok) {
						log.warn("macroSheet", "a macro run's history group did not open", result.refusal.reason)
					}

					return result.ok
				},
				() => false
			)
	}

	public async endGroup(action: "commit" | "rollback"): Promise<MacroGroupEnd> {
		const group = this.group

		this.group = null
		this.overflow = null
		this.clip = null

		if (group === null || !(await group)) {
			return "unchanged"
		}

		const result = await (action === "rollback" ? this.takeBack(() => this.model.group(action)) : this.model.group(action))

		if (!result.ok) {
			// The group's state is unknown: whatever the run changed may still be there.
			log.warn("macroSheet", "a macro run's history group did not close", result.refusal.reason)

			return "changed"
		}

		return action === "commit" && result.steps > 0 ? "changed" : "unchanged"
	}

	// Undoes the run through `undo`. When that removes the sheet shown (one the run added), the sheet shown as the run
	// began is shown again.
	public async takeBack<T>(undo: () => Promise<T>): Promise<T> {
		const { sheet } = this.model.getSnapshot()
		const result = await undo()

		if (this.startSheet !== null && !this.model.getSnapshot().sheets.some(entry => entry.id === sheet)) {
			this.model.setSheet(this.startSheet)
		}

		return result
	}

	// A command through the grid, within the open group; the session's refusal as it gave it.
	private async edit(command: SheetCommand): Promise<SheetCommandResult | MacroBridgeRefusal> {
		const group = this.group

		if (group === null) {
			return macroRefusal("previewOfficeMacroRefusedStopped")
		}

		if (!(await group)) {
			return macroRefusal("previewOfficeMacroRefusedWorkbook")
		}

		// Read as the write is sent: the view may have turned read-only while the group opened.
		if (this.model.getSnapshot().readOnly) {
			return refused(this.refusalText({ reason: "readOnly" }))
		}

		// The run's selection is the object model's, which no edit moves: the grid follows a macro's selects, activations
		// and added sheets alone, so the two stay the same.
		const result = await this.model.command(command, false, false)

		if (!result.ok && result.refusal.reason === "tooLarge" && result.refusal.detail === "history") {
			this.overflow?.()
		}

		return result
	}

	// A command through the grid, within the open group; its refusal as VBA error 1004.
	private async run(command: SheetCommand): Promise<SheetCommandResult | MacroBridgeRefusal> {
		const result = await this.edit(command)

		return result instanceof MacroBridgeRefusal || result.ok ? result : refused(this.refusalText(result.refusal))
	}

	// -----------------------------------------------------------------------------------------------------------
	// What the bridge reads synchronously

	public async ready(): Promise<void> {
		await this.group
	}

	public async previewReady(): Promise<void> {
		await this.group
		await Promise.all([this.currentNames(), this.currentExtents()])
	}

	public sheets(): readonly MacroBridgeSheet[] {
		return this.model.getSnapshot().sheets.map(sheet => ({ id: sheet.id, name: sheet.name }))
	}

	public extent(sheet: SheetId): MacroSheetExtent | undefined {
		const layout = this.model.layout(sheet)
		const known = this.extents.get(sheet)

		return layout === null ? known : grown(known, layout.rowCount, layout.colCount)
	}

	private async readCodeNames(): Promise<ReadonlyMap<SheetId, string>> {
		try {
			const entries = await this.model.session.query("codeNames", {})

			return new Map(entries.map(entry => [entry.sheet, entry.codeName]))
		} catch (e) {
			log.warn("macroSheet", "the sheets' codeNames could not be read for a macro run", e)

			return new Map()
		}
	}

	public definedNames(): readonly MacroDefinedName[] {
		return this.names
	}

	// -----------------------------------------------------------------------------------------------------------
	// Calls

	// The sheets with their codeNames (a sheet module's code acts on the sheet whose codeName is the module's name).
	public async list(): Promise<MacroCallResult<"sheet.list">> {
		this.codeNames ??= this.readCodeNames()

		const codeNames = await this.codeNames
		const { sheets, sheet } = this.model.getSnapshot()

		return {
			sheets: sheets.map(entry => {
				const codeName = codeNames.get(entry.id)

				return {
					id: entry.id,
					name: entry.name,
					kind: entry.kind,
					state: entry.state,
					...(codeName === undefined ? {} : { codeName })
				}
			}),
			active: sheet
		}
	}

	public async read(
		request: { readonly sheet: SheetId; readonly range: SheetRange; readonly what: MacroReadWhat },
		signal: AbortSignal
	): Promise<MacroReadReply | MacroBridgeRefusal> {
		const result = await this.model.session.query(
			"cells.block",
			{ sheet: request.sheet, range: request.range, what: request.what },
			{ signal }
		)

		return "refused" in result
			? macroRefusal(result.refused === "sheet" ? "previewOfficeMacroRefusedNoSheet" : "previewOfficeMacroRefusedRangeTooLarge")
			: result
	}

	// One write can carry several statements' cells (the client coalesces them). The session refuses a write whole for
	// one cell it cannot take (a locked cell, a formula it does not keep, a table header, part of an array formula):
	// the other cells are then written without the refused ones, as VBA keeps what earlier statements wrote, and the
	// first refused cell's reason is the error.
	public async write(
		request: { readonly sheet: SheetId; readonly cells: MacroTypedCells },
		signal?: AbortSignal
	): Promise<object | MacroBridgeRefusal> {
		const sheet = request.sheet
		let cells = request.cells
		let result = await this.edit({ type: "cells.values", sheet, cells })
		let refusal: SheetRefusal | null = null

		if (result instanceof MacroBridgeRefusal) {
			return result
		}

		if (!result.ok) {
			if (!cellRefusal(result.refusal)) {
				return refused(this.refusalText(result.refusal))
			}

			const check = await this.model.session
				.query("cells.refusals", { sheet, cells }, signal === undefined ? undefined : { signal })
				.catch((e: unknown) => {
					log.warn("macroSheet", "a macro write's refused cells could not be told apart", e)

					return { refused: new Uint32Array(0), refusal: null }
				})

			if (check.refusal === null) {
				return refused(this.refusalText(result.refusal))
			}

			const rest = withoutCells(cells, new Set(check.refused))

			if (rest === null) {
				return refused(this.refusalText(result.refusal))
			}

			cells = rest
			refusal = check.refusal
			result = await this.edit({ type: "cells.values", sheet, cells })

			if (result instanceof MacroBridgeRefusal) {
				return result
			}

			if (!result.ok) {
				return refused(this.refusalText(result.refusal))
			}
		}

		let rows = 0
		let cols = 0

		for (let i = 0; i < cells.rows.length; i++) {
			rows = Math.max(rows, (cells.rows[i] ?? 0) + 1)
			cols = Math.max(cols, (cells.cols[i] ?? 0) + 1)
		}

		this.extents.set(sheet, grown(this.extents.get(sheet), rows, cols))

		return refusal === null ? {} : refused(this.refusalText(refusal))
	}

	public async command(command: MacroSheetCommand): Promise<MacroCallResult<"sheet.command"> | MacroBridgeRefusal> {
		switch (command.type) {
			case "sheet.add": {
				const before = new Set(this.model.getSnapshot().sheets.map(sheet => sheet.id))
				const result = await this.run(command)

				if (result instanceof MacroBridgeRefusal) {
					return result
				}

				const added = this.model.getSnapshot().sheets.find(sheet => !before.has(sheet.id))

				if (added !== undefined) {
					this.extents.set(added.id, { rows: 0, cols: 0 })
					// The object model makes it the active sheet.
					this.model.setSheet(added.id)
				}

				return added === undefined ? {} : { sheet: added.id }
			}
			case "clipboard.paste": {
				const clip = this.clip

				if (clip?.id !== command.clip) {
					return macroRefusal("previewOfficeMacroRefusedClipGone")
				}

				const text = clip.text

				const result = await this.run({
					type: "clipboard.paste",
					sheet: command.sheet,
					at: command.at,
					text,
					clip: command.clip,
					...(command.values === undefined ? {} : { values: command.values }),
					...(command.target === undefined ? {} : { target: command.target })
				})

				if (result instanceof MacroBridgeRefusal) {
					return result
				}

				// The pasted block's size is not known here: the extents are read again when next needed.
				this.extentsRead = null

				return {}
			}
			case "axis.insert": {
				const result = await this.run(command)

				if (result instanceof MacroBridgeRefusal) {
					return result
				}

				const added = command.spans.reduce((sum, span) => sum + span.count, 0)
				const known = this.extents.get(command.sheet)

				this.extents.set(
					command.sheet,
					command.axis === "rows"
						? grown(known, Math.min(SHEET_MAX_ROWS, (known?.rows ?? 0) + added), 0)
						: grown(known, 0, Math.min(SHEET_MAX_COLS, (known?.cols ?? 0) + added))
				)
				this.namesRead = null

				return {}
			}
			case "axis.delete":
			case "sheet.rename": {
				const result = await this.run(command)

				if (result instanceof MacroBridgeRefusal) {
					return result
				}

				// Names referring to what moved or was renamed are rewritten: read again when next needed.
				this.namesRead = null

				return {}
			}
			case "cells.clear":
			case "format.apply":
			case "axis.resize":
			case "sort.apply": {
				const result = await this.run(command)

				return result instanceof MacroBridgeRefusal ? result : {}
			}
		}
	}

	public async query(
		query: MacroSheetQuery,
		signal: AbortSignal
	): Promise<MacroSheetQueryResults[MacroSheetQueryType] | MacroBridgeRefusal> {
		const session = this.model.session

		switch (query.type) {
			case "navigate":
				return session.query(
					"navigate",
					{ sheet: query.sheet, row: query.row, col: query.col, direction: query.direction, to: "dataEdge" },
					{ signal }
				)
			case "dataRegion":
				return session.query("dataRegion", { sheet: query.sheet, row: query.row, col: query.col }, { signal })
			case "find": {
				const found = await session.query(
					"find",
					{
						scope: { sheet: query.sheet },
						...(query.within === undefined ? {} : { within: query.within }),
						text: query.text,
						matchCase: query.matchCase,
						wholeCell: query.wholeCell,
						lookIn: query.lookIn,
						...(query.from === undefined ? {} : { from: { sheet: query.sheet, row: query.from.row, col: query.from.col } }),
						...(query.start === undefined ? {} : { start: query.start }),
						limit: query.limit
					},
					{ signal }
				)
				// Triples (sheet, row, col) as pairs (row, col): the scope is one sheet.
				const count = Math.min(query.limit, Math.floor(found.cells.length / 3))
				const cells = new Uint32Array(count * 2)

				for (let k = 0; k < count; k++) {
					cells[k * 2] = found.cells[k * 3 + 1] ?? 0
					cells[k * 2 + 1] = found.cells[k * 3 + 2] ?? 0
				}

				return { cells, more: found.more || found.cells.length / 3 > count }
			}
			case "formulaPreview":
				return session.query("formulaPreview", { sheet: query.sheet, formula: query.formula }, { signal })
			case "copy": {
				const result = await session.query("copy", { sheet: query.sheet, range: query.range, cut: false }, { signal })

				if ("refused" in result) {
					return { refused: result.refused }
				}

				this.clip = { id: result.clip, text: result.text }

				const copy = { clip: result.clip, ...(result.rows === undefined ? {} : { rows: result.rows }) }

				return copy
			}
			case "axisSize": {
				const layout = this.model.layout(query.sheet) ?? (await session.layout(query.sheet).catch(() => null))

				if (layout === null) {
					return macroRefusal("previewOfficeMacroRefusedNoSheet")
				}

				return { size: axisSpanSize(query.axis === "rows" ? layout.rows : layout.cols, query.spans) }
			}
			case "shapes": {
				const layout = this.model.layout(query.sheet) ?? (await session.layout(query.sheet).catch(() => null))
				const objects = layout?.extensions?.drawings?.objects ?? []

				return { shapes: objects.map(object => ({ name: object.name, onAction: object.macro ?? "" })) }
			}
			case "names":
				await this.currentNames()

				return { names: this.names }
		}
	}

	// Shows request.sheet with ranges selected, active the active cell when it lies in them (the first range's first cell
	// otherwise); without ranges, as the grid last showed it, answering its selection.
	public select(request: {
		readonly sheet: SheetId
		readonly ranges: readonly SheetRange[]
		readonly active?: { readonly row: number; readonly col: number }
	}): MacroBridgeAnswer<object> {
		const model = this.model
		const first = request.ranges[0]

		const target = model.getSnapshot().sheets.find(sheet => sheet.id === request.sheet)

		if (target === undefined) {
			return macroRefusal("previewOfficeMacroRefusedNoSheet")
		}

		// As in Excel, a hidden sheet cannot be selected (and a very hidden one is the file's machinery, never shown).
		if (target.state !== "visible") {
			return macroRefusal("previewOfficeMacroRefusedSheetHidden")
		}

		if (model.getSnapshot().sheet !== request.sheet) {
			model.setSheet(request.sheet)
		}

		if (first === undefined) {
			return this.shownSelection(request.sheet)
		}

		const last = request.ranges[request.ranges.length - 1] ?? first
		const asked = request.active
		const active =
			asked !== undefined &&
			request.ranges.some(
				range =>
					asked.row >= range.startRow && asked.row <= range.endRow && asked.col >= range.startCol && asked.col <= range.endCol
			)
				? { row: asked.row, col: asked.col }
				: { row: first.startRow, col: first.startCol }

		model.select({
			active,
			anchor: { row: last.startRow, col: last.startCol },
			focus: { row: last.endRow, col: last.endCol },
			ranges: request.ranges
		})

		return {}
	}

	// The selection of the sheet the grid shows. One first shown now has the file's once its layout is there, which the
	// grid asked for before this does.
	private async shownSelection(sheet: SheetId): Promise<object> {
		const model = this.model

		if (model.layout(sheet) === null) {
			await model.session.layout(sheet).catch(() => null)
		}

		const { sheet: shown, selection } = model.getSnapshot()

		return shown === sheet ? { ranges: selection.ranges, active: { row: selection.active.row, col: selection.active.col } } : {}
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The run controller's adapter

export interface SheetMacroAdapterOptions {
	readonly host: SheetMacroHost
	readonly model: SheetGridModel
	// The file's name now (Workbook.Name; no path).
	readonly fileName: () => string
	// The workbook's codeName (its document module's name), as the file has it.
	readonly workbookCodeName: string | undefined
	// The pixels of the workbook's widest digit (sheetDigitWidth.ts); absent for the default font's.
	readonly digitPx?: number | undefined
	readonly pauseAutosave: () => void
	readonly resumeAutosave: () => void
	readonly setChromeInert: (inert: boolean) => void
	readonly focusDocument: () => void
	// [Keep changes]: the normal save path; resolves once the save landed, rejects when it failed.
	readonly save: () => Promise<void>
}

export class SheetMacroUndoError extends Error {
	constructor() {
		super("The workbook was edited after the macro ran")
		this.name = "SheetMacroUndoError"
	}
}

export function sheetMacroAdapter(options: SheetMacroAdapterOptions): MacroHostAdapter {
	const { host, model } = options
	// The run's step (SheetGridModel.groupStep), until [Undo run] took it back.
	let runStep: number | null = null

	return {
		kind: "sheet",
		sheet: host,
		init: caller => {
			const { sheet, selection } = model.getSnapshot()
			const init: MacroRunInit = {
				host: "sheet",
				...(caller === undefined ? {} : { caller }),
				workbookName: options.fileName(),
				...(options.workbookCodeName === undefined ? {} : { workbookCodeName: options.workbookCodeName }),
				sheet: {
					active: sheet,
					selection: selection.ranges,
					activeCell: { row: selection.active.row, col: selection.active.col },
					...(options.digitPx === undefined ? {} : { digitPx: options.digitPx })
				}
			}

			return init
		},
		pauseAutosave: options.pauseAutosave,
		resumeAutosave: options.resumeAutosave,
		setChromeInert: options.setChromeInert,
		focusDocument: options.focusDocument,
		beginGroup: overflow => {
			runStep = null
			host.beginGroup(overflow)
		},
		endGroup: async action => {
			const end = await host.endGroup(action)

			runStep = end === "changed" ? (model.groupStep()?.id ?? null) : null

			return end
		},
		save: options.save,
		undoRun: async () => {
			// An edit or an undo still on its way decides what is on top.
			await model.answered()

			const step = model.groupStep()

			// Only the run's own step: an edit made after it would be undone instead.
			if (step === null || step.id !== runStep) {
				throw new SheetMacroUndoError()
			}

			// The user's own undo may have taken the step back already: nothing is left to undo then.
			if (step.applied) {
				const result = await host.takeBack(() => model.undo())

				if (!result.ok) {
					throw new Error(`the macro run could not be undone (${result.refusal.reason})`)
				}
			}

			runStep = null
		}
	}
}
