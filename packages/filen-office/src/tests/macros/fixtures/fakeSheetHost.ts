import { MacroBridgeClient, type MacroBridgeEnd, type MacroBridgeNext } from "../../../core/macros/bridge/client"
import {
	MACRO_CELL,
	type MacroCall,
	type MacroCellKind,
	type MacroCellStyle,
	type MacroNameInfo,
	type MacroReply,
	type MacroRunInit,
	type MacroSandboxMessage,
	type MacroShapeInfo,
	type MacroSheetCommand,
	type MacroSheetQuery,
	macroReplyBytes
} from "../../../core/macros/bridge/protocol"
import { compileProject } from "../../../core/macros/lang/compile"
import { MACRO_LIBRARY_CLASSES } from "../../../core/macros/lang/classes"
import { createMacroObjectBuiltins } from "../../../core/macros/lang/builtins/objects"
import { type MacroRunResult, MacroVm } from "../../../core/macros/lang/vm"
import { createMacroExcelModel, type MacroExcelModel } from "../../../core/macros/model/excel"
import type { SheetId, SheetKind, SheetRange, SheetState } from "../../../core/sheet/protocol"
import { allBuiltins } from "../builtinsHarness"

// A fake spreadsheet page for the Excel object model's tests: an in-memory workbook that answers the bridge protocol
// (core/macros/bridge/protocol.ts) the way the page does, and logs every call. No formula engine: a written formula is
// kept as its text and reads as Empty; formulaPreview answers through `preview`, which refuses what the page's
// writtenFormulaProblem refuses (REFUSED_FORMULA) and answers 0 otherwise.

// The functions and references the page refuses in a formula (core/sheet/input/formulaCheck.ts).
export const REFUSED_FORMULA = /\b(HYPERLINK|INDIRECT|WEBSERVICE|FILTERXML|RTD|CALL|REGISTER\.ID|EXEC)\s*\(|\[|\|/i

// Text inside a formula's string literals and quoted sheet names ('Call (2)'!A1) is not called; a bracket in a quoted
// name ('[Other.xlsx]Sheet'!A1) still names another workbook.
export function pagePreview(formula: string): unknown {
	return REFUSED_FORMULA.test(formula.replace(/"(?:[^"]|"")*"|'(?:[^'[]|'')*'/g, '""'))
		? { refused: "formula" }
		: { value: 0, error: false, rows: 1, cols: 1 }
}

export interface FakeCell {
	kind: MacroCellKind
	number: number
	text: string
	formula?: string
}

interface FakeCellAt {
	readonly row: number
	readonly col: number
}

export interface FakeSheet {
	readonly id: SheetId
	name: string
	readonly kind: SheetKind
	readonly state: SheetState
	readonly cells: Map<string, FakeCell>
	readonly styles: Map<string, MacroCellStyle>
	codeName?: string
	readonly shapes: MacroShapeInfo[]
	// Pixels by index; 20 and 64 by default.
	readonly rowSizes: Map<number, number>
	readonly colSizes: Map<number, number>
	// Rows a filter hides, which a copy leaves out.
	readonly filteredOut: Set<number>
}

export const PLAIN_STYLE: MacroCellStyle = Object.freeze({
	numFmt: "General",
	bold: false,
	italic: false,
	underline: null,
	size: 11,
	font: "Calibri",
	color: 0,
	fill: null,
	align: null,
	valign: null,
	wrap: false
})

const key = (row: number, col: number): string => `${row}:${col}`

function filled(sheet: FakeSheet, row: number, col: number): boolean {
	const cell = sheet.cells.get(key(row, col))

	return cell !== undefined && (cell.kind !== MACRO_CELL.EMPTY || cell.formula !== undefined)
}

export class FakeSheetHost {
	readonly sheets: FakeSheet[] = []
	active: SheetId = 0
	readonly log: MacroCall[] = []
	readonly commands: MacroSheetCommand[] = []
	readonly queries: MacroSheetQuery[] = []
	readonly statuses: string[] = []
	readonly selections: { sheet: SheetId; ranges: readonly SheetRange[]; active?: FakeCellAt }[] = []
	// What the grid has selected on each sheet (A1 when absent), which a ui.select without ranges answers.
	readonly shown = new Map<SheetId, { ranges: readonly SheetRange[]; active: FakeCellAt }>()
	readonly dialogs: MacroCall[] = []
	// Answers of the next dialogs, in order: a MsgBox button or an InputBox text (undefined: Cancel).
	readonly answers: (number | string | undefined)[] = []
	preview: (formula: string) => unknown = pagePreview
	readonly names: MacroNameInfo[] = []
	// The cells as they were copied.
	private readonly clips = new Map<number, { range: SheetRange; rows: readonly number[]; cells: ReadonlyMap<string, FakeCell> }>()
	private nextClip = 7
	private nextSheet = 100

	constructor(names: readonly string[] = ["Sheet1", "Sheet2"]) {
		for (const [index, name] of names.entries()) {
			this.sheets.push({
				id: index,
				name,
				kind: "worksheet",
				state: "visible",
				cells: new Map(),
				styles: new Map(),
				shapes: [],
				rowSizes: new Map(),
				colSizes: new Map(),
				filteredOut: new Set()
			})
		}
	}

	sheet(id: SheetId = 0): FakeSheet {
		const sheet = this.sheets.find(item => item.id === id)

		if (sheet === undefined) {
			throw new Error(`no sheet ${id}`)
		}

		return sheet
	}

	set(row: number, col: number, value: number | string | boolean, sheet: SheetId = 0): void {
		const cell: FakeCell =
			typeof value === "number"
				? { kind: MACRO_CELL.NUMBER, number: value, text: "" }
				: typeof value === "boolean"
					? { kind: MACRO_CELL.BOOLEAN, number: value ? 1 : 0, text: "" }
					: { kind: MACRO_CELL.STRING, number: 0, text: value }

		this.sheet(sheet).cells.set(key(row, col), cell)
	}

	get(row: number, col: number, sheet: SheetId = 0): FakeCell | undefined {
		return this.sheet(sheet).cells.get(key(row, col))
	}

	style(row: number, col: number, sheet: SheetId = 0): MacroCellStyle {
		return this.sheet(sheet).styles.get(key(row, col)) ?? PLAIN_STYLE
	}

	answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply } {
		if (message.type !== "call") {
			throw new Error("not a call")
		}

		const call = message.call

		this.log.push(call)

		let reply: MacroReply

		try {
			reply = { outcome: "ok", result: this.serve(call) }
		} catch (error) {
			if (!(error instanceof Refusal)) {
				throw error
			}

			reply = { outcome: "refused", reason: error.message }
		}

		return { seq: message.seq, bytes: macroReplyBytes(reply), reply }
	}

	private serve(call: MacroCall): unknown {
		switch (call.op) {
			case "sheet.list":
				return {
					sheets: this.sheets.map(({ id, name, kind, state, codeName }) =>
						codeName === undefined ? { id, name, kind, state } : { id, name, kind, state, codeName }
					),
					active: this.active
				}
			case "sheet.read":
				return this.read(call.sheet, call.range, call.what)
			case "sheet.write": {
				const { rows, cols, kinds, numbers, strings } = call.cells
				const sheet = this.sheet(call.sheet)

				for (let i = 0; i < rows.length; i++) {
					const kind = (kinds[i] ?? 0) as MacroCellKind
					const at = key(rows[i] ?? 0, cols[i] ?? 0)

					if (kind === MACRO_CELL.ENTRY) {
						const text = strings[numbers[i] ?? 0] ?? ""

						if (text.startsWith("=")) {
							if (/HYPERLINK|INDIRECT|\[/i.test(text)) {
								throw new Refusal("This formula is not allowed")
							}

							sheet.cells.set(at, { kind: MACRO_CELL.EMPTY, number: 0, text: "", formula: text })
						} else if (text === "") {
							sheet.cells.delete(at)
						} else if (!Number.isNaN(Number(text))) {
							sheet.cells.set(at, { kind: MACRO_CELL.NUMBER, number: Number(text), text: "" })
						} else if (text.toUpperCase() === "TRUE" || text.toUpperCase() === "FALSE") {
							sheet.cells.set(at, { kind: MACRO_CELL.BOOLEAN, number: text.toUpperCase() === "TRUE" ? 1 : 0, text: "" })
						} else {
							sheet.cells.set(at, { kind: MACRO_CELL.STRING, number: 0, text })
						}
					} else if (kind === MACRO_CELL.STRING) {
						sheet.cells.set(at, { kind, number: 0, text: strings[numbers[i] ?? 0] ?? "" })
					} else if (kind === MACRO_CELL.EMPTY) {
						sheet.cells.delete(at)
					} else {
						sheet.cells.set(at, { kind, number: numbers[i] ?? 0, text: "" })
					}
				}

				return {}
			}
			case "sheet.command":
				this.commands.push(call.command)

				return this.command(call.command)
			case "sheet.query":
				this.queries.push(call.query)

				return this.query(call.query)
			case "ui.select":
				return this.select(call)
			case "dialog.msgbox": {
				this.dialogs.push(call)

				const answer = this.answers.shift()

				return { button: typeof answer === "number" ? answer : 1 }
			}
			case "dialog.inputbox": {
				this.dialogs.push(call)

				const answer = this.answers.shift()

				return { value: typeof answer === "number" ? String(answer) : answer }
			}
			case "status":
				this.statuses.push(call.text)

				return {}
			default:
				throw new Error(`unexpected ${call.op}`)
		}
	}

	private select(call: { sheet: SheetId; ranges: readonly SheetRange[]; active?: FakeCellAt }): unknown {
		const { sheet, ranges, active } = call

		this.selections.push({ sheet, ranges, ...(active === undefined ? {} : { active }) })
		this.active = sheet

		const first = ranges[0]

		if (first === undefined) {
			return this.shown.get(sheet) ?? { ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }], active: { row: 0, col: 0 } }
		}

		this.shown.set(sheet, { ranges, active: active ?? { row: first.startRow, col: first.startCol } })

		return {}
	}

	private read(id: SheetId, range: SheetRange, what: "values" | "formulas" | "text" | "formats"): unknown {
		const sheet = this.sheet(id)
		const rows = range.endRow - range.startRow + 1
		const cols = range.endCol - range.startCol + 1

		if (what === "formats") {
			const styles: MacroCellStyle[] = [PLAIN_STYLE]
			const styleIndex = new Uint32Array(rows * cols)

			for (let r = 0; r < rows; r++) {
				for (let c = 0; c < cols; c++) {
					const style = sheet.styles.get(key(range.startRow + r, range.startCol + c))

					if (style !== undefined) {
						styleIndex[r * cols + c] = styles.length
						styles.push(style)
					}
				}
			}

			return { rows, cols, styleIndex, styles }
		}

		const kinds = new Uint8Array(rows * cols)
		const numbers = new Float64Array(rows * cols)
		const strings: string[] = []

		for (let r = 0; r < rows; r++) {
			for (let c = 0; c < cols; c++) {
				const cell = sheet.cells.get(key(range.startRow + r, range.startCol + c))
				const i = r * cols + c

				if (cell === undefined) {
					continue
				}

				if (what === "values") {
					kinds[i] = cell.kind
					numbers[i] = cell.kind === MACRO_CELL.STRING ? strings.length : cell.number

					if (cell.kind === MACRO_CELL.STRING) {
						strings.push(cell.text)
					}

					continue
				}

				const text =
					what === "formulas" && cell.formula !== undefined
						? cell.formula
						: cell.kind === MACRO_CELL.STRING
							? cell.text
							: cell.kind === MACRO_CELL.BOOLEAN
								? cell.number === 0
									? "FALSE"
									: "TRUE"
								: cell.kind === MACRO_CELL.EMPTY
									? ""
									: String(cell.number)

				if (text !== "") {
					kinds[i] = MACRO_CELL.STRING
					numbers[i] = strings.length
					strings.push(text)
				}
			}
		}

		return { rows, cols, kinds, numbers, strings }
	}

	private command(command: MacroSheetCommand): unknown {
		switch (command.type) {
			case "sheet.add": {
				const id = this.nextSheet++
				const sheet: FakeSheet = {
					id,
					name: command.name ?? `Sheet${id}`,
					kind: "worksheet",
					state: "visible",
					cells: new Map(),
					styles: new Map(),
					shapes: [],
					rowSizes: new Map(),
					colSizes: new Map(),
					filteredOut: new Set()
				}

				this.sheets.splice(command.index ?? this.sheets.length, 0, sheet)

				return { sheet: id }
			}
			case "sheet.rename":
				if (command.name.length > 31) {
					throw new Refusal("Invalid sheet name")
				}

				this.sheet(command.sheet).name = command.name

				return {}
			case "cells.clear": {
				const sheet = this.sheet(command.sheet)

				for (const range of command.ranges) {
					for (const map of command.what === "contents"
						? [sheet.cells]
						: command.what === "formats"
							? [sheet.styles]
							: [sheet.cells, sheet.styles]) {
						for (const at of [...map.keys()]) {
							const [row, col] = at.split(":").map(Number) as [number, number]

							if (row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol) {
								map.delete(at)
							}
						}
					}
				}

				return {}
			}
			case "format.apply": {
				const sheet = this.sheet(command.sheet)

				for (const range of command.ranges) {
					for (let row = range.startRow; row <= Math.min(range.endRow, range.startRow + 50); row++) {
						for (let col = range.startCol; col <= Math.min(range.endCol, range.startCol + 50); col++) {
							const style = { ...(sheet.styles.get(key(row, col)) ?? PLAIN_STYLE) }
							const patch = command.patch

							if (patch.bold !== undefined) style.bold = patch.bold
							if (patch.italic !== undefined) style.italic = patch.italic
							if (patch.underline !== undefined) style.underline = patch.underline
							if (patch.size !== undefined) style.size = patch.size
							if (patch.font !== undefined) style.font = patch.font
							if (patch.color !== undefined) style.color = patch.color ?? 0
							if (patch.fill !== undefined) style.fill = patch.fill
							if (patch.align !== undefined) style.align = patch.align
							if (patch.valign !== undefined) style.valign = patch.valign
							if (patch.wrap !== undefined) style.wrap = patch.wrap
							if (patch.numFmt !== undefined) style.numFmt = patch.numFmt

							sheet.styles.set(key(row, col), Object.freeze(style))
						}
					}
				}

				return {}
			}
			case "axis.resize": {
				const sheet = this.sheet(command.sheet)
				const sizes = command.axis === "rows" ? sheet.rowSizes : sheet.colSizes

				for (let i = 0; i < command.indices.length; i++) {
					sizes.set(command.indices[i] ?? 0, command.sizes[i] ?? 0)
				}

				return {}
			}
			case "axis.insert":
			case "axis.delete": {
				const sheet = this.sheet(command.sheet)
				const moved = new Map<string, FakeCell>()

				for (const [at, cell] of sheet.cells) {
					const [row, col] = at.split(":").map(Number) as [number, number]
					let index = command.axis === "rows" ? row : col
					let removed = false

					for (const span of command.spans) {
						if (command.type === "axis.insert" && index >= span.at) {
							index += span.count
						} else if (command.type === "axis.delete" && index >= span.at) {
							if (index < span.at + span.count) {
								removed = true
							} else {
								index -= span.count
							}
						}
					}

					if (!removed) {
						moved.set(command.axis === "rows" ? key(index, col) : key(row, index), cell)
					}
				}

				sheet.cells.clear()

				for (const [at, cell] of moved) {
					sheet.cells.set(at, cell)
				}

				if (command.type === "axis.insert" && command.axis === "rows") {
					const hidden = [...sheet.filteredOut]

					sheet.filteredOut.clear()

					for (const row of hidden) {
						sheet.filteredOut.add(command.spans.reduce((index, span) => (index >= span.at ? index + span.count : index), row))
					}
				}

				return {}
			}
			case "clipboard.paste": {
				const clip = this.clips.get(command.clip)

				if (clip === undefined) {
					throw new Refusal("No copy")
				}

				const to = this.sheet(command.sheet)
				const rows = clip.rows.length
				const cols = clip.range.endCol - clip.range.startCol + 1
				const height = command.target === undefined ? rows : command.target.endRow - command.target.startRow + 1
				const width = command.target === undefined ? cols : command.target.endCol - command.target.startCol + 1
				// Repeated over a target of whole multiples of the copy, as the page does.
				const fills = height % rows === 0 && width % cols === 0

				for (let r = 0; r < (fills ? height : rows); r++) {
					for (let c = 0; c < (fills ? width : cols); c++) {
						const cell = clip.cells.get(key(clip.rows[r % rows] ?? 0, clip.range.startCol + (c % cols)))
						const at = key(command.at.row + r, command.at.col + c)

						if (cell === undefined) {
							to.cells.delete(at)
						} else {
							to.cells.set(at, { ...cell })
						}
					}
				}

				return {}
			}
			case "sort.apply": {
				const sheet = this.sheet(command.sheet)
				const range = command.range
				const first = command.header ? range.startRow + 1 : range.startRow
				const rows: FakeCell[][] = []

				for (let row = first; row <= range.endRow; row++) {
					const cells: FakeCell[] = []

					for (let col = range.startCol; col <= range.endCol; col++) {
						cells.push(sheet.cells.get(key(row, col)) ?? { kind: MACRO_CELL.EMPTY, number: 0, text: "" })
					}

					rows.push(cells)
				}

				const value = (cell: FakeCell | undefined): number | string =>
					cell?.kind === MACRO_CELL.STRING ? cell.text : (cell?.number ?? 0)

				rows.sort((a, b) => {
					for (const { index, descending } of command.keys) {
						// A key is a column of the sheet.
						const x = value(a[index - range.startCol])
						const y = value(b[index - range.startCol])

						if (x !== y) {
							return (x < y ? -1 : 1) * (descending ? -1 : 1)
						}
					}

					return 0
				})

				for (const [r, cells] of rows.entries()) {
					for (const [c, cell] of cells.entries()) {
						sheet.cells.set(key(first + r, range.startCol + c), cell)
					}
				}

				return {}
			}
			default:
				return {}
		}
	}

	private query(query: MacroSheetQuery): unknown {
		switch (query.type) {
			case "navigate": {
				const sheet = this.sheet(query.sheet)
				const vertical = query.direction === "up" || query.direction === "down"
				const step = query.direction === "down" || query.direction === "right" ? 1 : -1
				const limit = vertical ? 1_048_575 : 16_383
				const at = (index: number): boolean => (vertical ? filled(sheet, index, query.col) : filled(sheet, query.row, index))
				const start = vertical ? query.row : query.col
				let next = start + step

				if (next < 0 || next > limit) {
					return { row: query.row, col: query.col }
				}

				if (at(start) && at(next)) {
					while (next + step >= 0 && next + step <= limit && at(next + step)) {
						next += step
					}
				} else {
					while (next >= 0 && next <= limit && !at(next)) {
						next += step
					}

					next = Math.max(0, Math.min(limit, next))
				}

				return vertical ? { row: next, col: query.col } : { row: query.row, col: next }
			}
			case "dataRegion": {
				const sheet = this.sheet(query.sheet)
				const box = { startRow: query.row, startCol: query.col, endRow: query.row, endCol: query.col }

				for (let changed = true; changed;) {
					changed = false

					for (let row = Math.max(0, box.startRow - 1); row <= box.endRow + 1; row++) {
						for (let col = Math.max(0, box.startCol - 1); col <= box.endCol + 1; col++) {
							const inside = row >= box.startRow && row <= box.endRow && col >= box.startCol && col <= box.endCol

							if (!inside && filled(sheet, row, col)) {
								box.startRow = Math.min(box.startRow, row)
								box.endRow = Math.max(box.endRow, row)
								box.startCol = Math.min(box.startCol, col)
								box.endCol = Math.max(box.endCol, col)
								changed = true
							}
						}
					}
				}

				return box
			}
			case "find": {
				const sheet = this.sheet(query.sheet)
				const hits: [number, number][] = []

				for (const [at, cell] of sheet.cells) {
					const [row, col] = at.split(":").map(Number) as [number, number]
					const text = cell.kind === MACRO_CELL.STRING ? cell.text : String(cell.number)
					const match = query.matchCase ? text : text.toLowerCase()
					const wanted = query.matchCase ? query.text : query.text.toLowerCase()
					const within =
						query.within === undefined ||
						query.within.some(r => row >= r.startRow && row <= r.endRow && col >= r.startCol && col <= r.endCol)

					if (within && (query.wholeCell ? match === wanted : match.includes(wanted))) {
						hits.push([row, col])
					}
				}

				hits.sort((a, b) => a[0] - b[0] || a[1] - b[1])

				const from = query.from ?? { row: -1, col: -1 }
				const after = hits.filter(([row, col]) => row > from.row || (row === from.row && col > from.col))
				const ordered =
					query.start === "before"
						? hits.filter(([row, col]) => row < from.row || (row === from.row && col < from.col)).reverse()
						: [...after, ...hits.filter(hit => !after.includes(hit))]
				const found = ordered.slice(0, query.limit)

				return { cells: new Uint32Array(found.flat()), more: ordered.length > found.length }
			}
			case "formulaPreview":
				return this.preview(query.formula)
			case "axisSize": {
				const sheet = this.sheet(query.sheet)
				const sizes = query.axis === "rows" ? sheet.rowSizes : sheet.colSizes
				const fallback = query.axis === "rows" ? 20 : 64
				let size: number | undefined

				for (const span of query.spans) {
					for (let i = span.at; i < span.at + Math.min(span.count, 1000); i++) {
						const px = sizes.get(i) ?? fallback

						if (size !== undefined && size !== px) {
							return { size: null }
						}

						size = px
					}
				}

				return { size: size ?? fallback }
			}
			case "shapes":
				return { shapes: this.sheet(query.sheet).shapes }
			case "names":
				return { names: this.names }
			case "copy": {
				const clip = this.nextClip++
				const { cells, filteredOut } = this.sheet(query.sheet)
				const { startRow, endRow } = query.range
				const rows: number[] = []

				for (let row = startRow; row <= endRow; row++) {
					if (!filteredOut.has(row)) {
						rows.push(row)
					}
				}

				this.clips.set(clip, { range: query.range, rows, cells: new Map(cells) })

				return filteredOut.size === 0 ? { clip } : { clip, rows: rows.length }
			}
			default:
				return {}
		}
	}
}

class Refusal extends Error {}

// ---------------------------------------------------------------------------------------------------------------
// Running macros against the fake host

export interface ExcelRun {
	readonly result: MacroRunResult
	readonly end: MacroBridgeEnd
	// Debug.Print lines.
	readonly lines: string[]
}

export interface ExcelHarness {
	readonly vm: MacroVm
	readonly client: MacroBridgeClient
	readonly model: MacroExcelModel
	readonly page: FakeSheetHost
	run(init?: Partial<MacroRunInit>, name?: string): ExcelRun
}

export function excelHarness(
	modules: string | readonly { name: string; source: string; kind?: "standard" | "document" | "class" }[],
	page = new FakeSheetHost()
): ExcelHarness {
	const client = new MacroBridgeClient()
	const model = createMacroExcelModel(client)
	const natives = new Map([...allBuiltins(), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES), ...model.natives])
	const specs = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules
	const program = compileProject(
		specs.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: [] })),
		{ language: "vba", globals: new Set(["err", "doevents", ...natives.keys()]), intrinsics: model.intrinsics }
	)

	for (const module of program.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message} at ${module.error.line}:${module.error.col}`)
		}
	}

	const vm = new MacroVm(program, { natives, classes: MACRO_LIBRARY_CLASSES, documentObject: model.documentObject })

	const run = (init: Partial<MacroRunInit> = {}, name = "Main"): ExcelRun => {
		const index = vm.program.procedures.findIndex(p => p.name.toLowerCase() === name.toLowerCase())

		if (index < 0) {
			throw new Error(`no procedure ${name}`)
		}

		client.beginRun(vm.ledger)
		model.beginRun({
			host: "sheet",
			sheet: { active: page.active, selection: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }], activeCell: { row: 0, col: 0 } },
			...init
		})

		let step = vm.start(index)

		for (let guard = 0; guard < 10_000_000; guard++) {
			if (step.kind === "yield") {
				step = vm.step()
			} else if (step.kind === "host") {
				let message = client.send(step.request)

				for (;;) {
					const next = client.receive(page.answer(message))

					if (next.kind === "send") {
						message = next.message
						continue
					}

					if (next.kind !== "resume") {
						throw new Error(`unexpected ${next.kind}`)
					}

					step = vm.resume(next.bytes, next.reply)
					break
				}
			} else {
				let next: MacroBridgeNext = client.endRun(step.result)

				while (next.kind === "send") {
					next = client.receive(page.answer(next.message))
				}

				if (next.kind !== "ended") {
					throw new Error(`unexpected ${next.kind}`)
				}

				const end = next.end

				return { result: step.result, end, lines: step.result.output.split("\n").slice(0, -1) }
			}
		}

		throw new Error("the run did not end")
	}

	return { vm, client, model, page, run }
}
