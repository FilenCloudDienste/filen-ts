import { describe, expect, it } from "vitest"
import { MacroBridgeClient, type MacroBridgeEnd, type MacroBridgeNext } from "../../core/macros/bridge/client"
import {
	MACRO_CELL,
	type MacroCall,
	type MacroCellKind,
	type MacroCellStyle,
	type MacroReply,
	type MacroSandboxMessage,
	macroMessageBytes,
	macroMessageStringBytes,
	macroReplyBytes
} from "../../core/macros/bridge/protocol"
import { EMPTY, type MacroValue, numberValue, stringValue } from "../../core/macros/lang/variant"
import type { MacroNative, MacroRunResult, MacroVm } from "../../core/macros/lang/vm"
import { MACRO_BRIDGE_LIMITS, MACRO_RUN_LIMITS } from "../../core/macros/limits"
import { liveHeap } from "../liveHeap"
import { expectCollected } from "../retained"
import { makeVm, procedureIndex } from "./vmHarness"

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

function num(value: MacroValue | undefined): number {
	return value?.type === "number" ? value.value : 0
}

function str(value: MacroValue | undefined): string {
	return value?.type === "string" ? value.value : ""
}

const PLAIN_STYLE: MacroCellStyle = {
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
}

// A test page: a sheet of cells, every message logged, answers built as the real page builds them.
class FakePage {
	readonly cells = new Map<string, { kind: MacroCellKind; number: number; text: string }>()
	// Cells not in the map: a computed fill (a large sheet, or cells that depend on others, as a spill does).
	fill: ((sheet: number, row: number, col: number) => { kind: MacroCellKind; number: number; text: string } | undefined) | undefined
	readonly log: MacroCall[] = []
	outstanding = false
	// Overrides of the next answers, by op.
	refuse: ((call: MacroCall) => string | undefined) | undefined
	declare: ((call: MacroCall, bytes: number) => number) | undefined
	terminate: ((call: MacroCall) => MacroReply | undefined) | undefined
	seqShift = 0

	answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply } {
		if (message.type !== "call") {
			throw new Error("not a call")
		}

		if (this.outstanding) {
			throw new Error("a second call while one is outstanding")
		}

		const call = message.call

		this.log.push(call)

		const refused = this.refuse?.(call)
		const reply: MacroReply =
			this.terminate?.(call) ??
			(refused === undefined ? { outcome: "ok", result: this.serve(call) } : { outcome: "refused", reason: refused })
		const bytes = macroReplyBytes(reply)

		return { seq: message.seq + this.seqShift, bytes: this.declare?.(call, bytes) ?? bytes, reply }
	}

	private serve(call: MacroCall): unknown {
		switch (call.op) {
			case "sheet.write": {
				const { rows, cols, kinds, numbers, strings } = call.cells

				for (let i = 0; i < rows.length; i++) {
					const kind = (kinds[i] ?? 0) as MacroCellKind
					const textual = kind === MACRO_CELL.STRING || kind === MACRO_CELL.ENTRY

					this.cells.set(`${call.sheet}:${rows[i]}:${cols[i]}`, {
						kind: kind === MACRO_CELL.ENTRY ? MACRO_CELL.STRING : kind,
						number: textual ? 0 : (numbers[i] ?? 0),
						text: textual ? (strings[numbers[i] ?? 0] ?? "") : ""
					})
				}

				return {}
			}
			case "sheet.read": {
				const { startRow, startCol, endRow, endCol } = call.range
				const rows = endRow - startRow + 1
				const cols = endCol - startCol + 1

				if (call.what === "formats") {
					return { rows, cols, styleIndex: new Uint32Array(rows * cols), styles: [PLAIN_STYLE] }
				}
				const kinds = new Uint8Array(rows * cols)
				const numbers = new Float64Array(rows * cols)
				const strings: string[] = []

				for (let r = 0; r < rows; r++) {
					for (let c = 0; c < cols; c++) {
						const cell =
							this.cells.get(`${call.sheet}:${startRow + r}:${startCol + c}`) ??
							this.fill?.(call.sheet, startRow + r, startCol + c)
						const i = r * cols + c

						if (cell === undefined) {
							continue
						}

						if (call.what !== "values" || cell.kind === MACRO_CELL.STRING) {
							kinds[i] = MACRO_CELL.STRING
							numbers[i] = strings.length
							strings.push(cell.kind === MACRO_CELL.STRING ? cell.text : String(cell.number))
						} else {
							kinds[i] = cell.kind
							numbers[i] = cell.number
						}
					}
				}

				return { rows, cols, kinds, numbers, strings }
			}
			case "dialog.msgbox":
				return { button: 1 }
			case "sheet.query":
				return { row: 0, col: 0 }
			default:
				return {}
		}
	}
}

interface Harness {
	readonly vm: MacroVm
	readonly client: MacroBridgeClient
	readonly page: FakePage
	// now: the driver's clock, when the test gives the client one.
	run(name?: string, now?: () => number): { result: MacroRunResult; end: MacroBridgeEnd }
}

function harness(source: string, ledgerBytes?: number): Harness {
	const client = new MacroBridgeClient()
	const page = new FakePage()
	const cell = (args: readonly MacroValue[]): { startRow: number; startCol: number; endRow: number; endCol: number } => ({
		startRow: num(args[0]),
		startCol: num(args[1]),
		endRow: num(args[0]),
		endCol: num(args[1])
	})
	const natives = new Map<string, MacroNative>([
		[
			"cellget",
			{
				call: (ctx, args) =>
					client.read(ctx, 0, cell(args), "values", view =>
						view.kind(0, 0) === MACRO_CELL.STRING ? stringValue(view.text(0, 0)) : numberValue(view.number(0, 0), "double")
					)
			}
		],
		["formulaget", { call: (ctx, args) => client.read(ctx, 0, cell(args), "formulas", view => stringValue(view.text(0, 0))) }],
		[
			"fontsize",
			{ call: (ctx, args) => client.read(ctx, 0, cell(args), "formats", view => numberValue(view.style(0, 0)?.size ?? 0, "double")) }
		],
		[
			"rangesum",
			{
				call: (ctx, args) =>
					client.read(
						ctx,
						0,
						{ startRow: num(args[0]), startCol: num(args[1]), endRow: num(args[2]), endCol: num(args[3]) },
						"values",
						view => {
							let sum = 0

							for (let r = 0; r < view.rows; r++) {
								for (let c = 0; c < view.cols; c++) {
									sum += view.number(r, c)
								}
							}

							return numberValue(sum, "double")
						}
					)
			}
		],
		[
			"cellset",
			{
				call: (ctx, args) => {
					const value = args[2]

					if (value?.type === "string") {
						client.put(0, num(args[0]), num(args[1]), MACRO_CELL.STRING, 0, value.value)
					} else {
						client.put(0, num(args[0]), num(args[1]), MACRO_CELL.NUMBER, num(value))
					}

					return client.endWrite(ctx)
				}
			}
		],
		[
			"sheetset",
			{
				call: (ctx, args) => {
					client.put(num(args[0]), num(args[1]), num(args[2]), MACRO_CELL.NUMBER, num(args[3]))

					return client.endWrite(ctx)
				}
			}
		],
		[
			"cellentry",
			{
				call: (ctx, args) => {
					client.put(0, num(args[0]), num(args[1]), MACRO_CELL.ENTRY, 0, str(args[2]))

					return client.endWrite(ctx)
				}
			}
		],
		[
			"msg",
			{
				call: (ctx, args) =>
					client.call(ctx, { op: "dialog.msgbox", prompt: str(args[0]), buttons: 0 }, r => numberValue(r.button, "integer"))
			}
		],
		[
			"statusline",
			{
				call: (_ctx, args) => {
					client.setStatus(str(args[0]))

					return EMPTY
				}
			}
		],
		["stat", { call: (ctx, args) => client.call(ctx, { op: "status", text: str(args[0]) }, () => EMPTY) }],
		[
			"rename",
			{ call: ctx => client.call(ctx, { op: "sheet.command", command: { type: "sheet.rename", sheet: 0, name: "x" } }, () => EMPTY) }
		],
		[
			"paint",
			{
				call: (ctx, args) =>
					client.call(
						ctx,
						{ op: "sheet.command", command: { type: "format.apply", sheet: 0, ranges: [cell(args)], patch: { bold: true } } },
						() => EMPTY
					)
			}
		],
		[
			"deleterow",
			{
				call: (ctx, args) =>
					client.call(
						ctx,
						{
							op: "sheet.command",
							command: { type: "axis.delete", sheet: 0, axis: "rows", spans: [{ at: num(args[0]), count: 1 }] }
						},
						() => EMPTY
					)
			}
		],
		[
			"findit",
			{
				call: (ctx, args) =>
					client.call(
						ctx,
						{
							op: "sheet.query",
							query: {
								type: "find",
								sheet: 0,
								text: "a",
								matchCase: false,
								wholeCell: false,
								lookIn: "values",
								limit: num(args[0])
							}
						},
						() => EMPTY
					)
			}
		]
	])
	const vm = makeVm(source, { natives, limits: ledgerBytes === undefined ? {} : { ledgerBytes } })

	const run = (name = "Main", now?: () => number): { result: MacroRunResult; end: MacroBridgeEnd } => {
		client.beginRun(vm.ledger)

		let step = vm.start(procedureIndex(vm, name))

		for (let guard = 0; guard < 10_000_000; guard++) {
			if (step.kind === "yield") {
				step = vm.step()
			} else if (step.kind === "host") {
				let message = client.send(step.request, now?.())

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

				return { result: step.result, end }
			}
		}

		throw new Error("the run did not end")
	}

	return { vm, client, page, run }
}

// Runs Main up to the dialog it shows and leaves the run waiting there: a WeakRef to every read reply it got.
function runToDialog(h: Harness): WeakRef<object>[] {
	const replies: WeakRef<object>[] = []

	h.client.beginRun(h.vm.ledger)

	let step = h.vm.start(procedureIndex(h.vm, "Main"))

	while (step.kind !== "done") {
		if (step.kind === "yield") {
			step = h.vm.step()
			continue
		}

		let message = h.client.send(step.request)

		while (true) {
			if (message.type === "call" && message.call.op === "dialog.msgbox") {
				return replies
			}

			const answer = h.page.answer(message)

			if (message.type === "call" && message.call.op === "sheet.read" && answer.reply.outcome === "ok") {
				replies.push(new WeakRef(answer.reply.result as object))
			}

			const next = h.client.receive(answer)

			if (next.kind === "send") {
				message = next.message
				continue
			}

			if (next.kind !== "resume") {
				throw new Error(`unexpected ${next.kind}`)
			}

			step = h.vm.resume(next.bytes, next.reply)
			break
		}
	}

	throw new Error("the run ended before its dialog")
}

const ops = (page: FakePage): string[] => page.log.map(call => call.op)

describe("macro bridge client: write coalescing and flush points", () => {
	it("coalesces a run's writes into one sheet.write at the end, a rewritten cell once with its last value", () => {
		const h = harness(main('For i = 0 To 99\ncellset i, 0, i\nNext\ncellset 5, 0, "last"'))
		const { result, end } = h.run()

		expect(result.outcome).toBe("done")
		expect(end).toEqual({})
		expect(ops(h.page)).toEqual(["sheet.write"])

		const write = h.page.log[0]

		expect(write?.op === "sheet.write" && write.cells.rows.length).toBe(100)
		expect(h.page.cells.get("0:5:0")).toEqual({ kind: MACRO_CELL.STRING, number: 0, text: "last" })
		expect(h.page.cells.get("0:7:0")).toEqual({ kind: MACRO_CELL.NUMBER, number: 7, text: "" })
		expect(h.vm.ledger.held).toBe(0)
	})

	it("flushes before a values read, and reads what was written", () => {
		const h = harness(main("cellset 0, 0, 41\nDebug.Print cellget(40, 20)\nDebug.Print cellget(0, 0)"))
		const { result } = h.run()

		expect(result.output).toBe(" 0 \n 41 \n")
		expect(ops(h.page)).toEqual(["sheet.write", "sheet.read"])
	})

	it("flushes a formulas read while any write is pending, a formats read only when it touches the pending area", () => {
		const formulas = harness(main('cellset 0, 0, 1\nDebug.Print "[" & formulaget(300, 300) & "]"'))

		expect(formulas.run().result.output).toBe("[]\n")
		expect(ops(formulas.page)).toEqual(["sheet.write", "sheet.read"])

		const outside = harness(main("cellset 0, 0, 1\nDebug.Print fontsize(300, 300)"))

		expect(outside.run().result.output).toBe(" 11 \n")
		expect(ops(outside.page)).toEqual(["sheet.read", "sheet.write"])

		const inside = harness(main("cellset 0, 0, 1\nDebug.Print fontsize(0, 0)"))

		expect(inside.run().result.output).toBe(" 11 \n")
		expect(ops(inside.page)).toEqual(["sheet.write", "sheet.read"])
	})

	it("sends a formula write at its statement, so a refused formula is error 1004 there", () => {
		const h = harness(
			main(
				'On Error Resume Next\ncellset 1, 0, 1\ncellentry 0, 0, "=HYPERLINK(1)"\nDebug.Print Err.Number; Err.Description\ncellentry 2, 0, "12"'
			)
		)

		h.page.refuse = call =>
			call.op === "sheet.write" && call.cells.strings.some(s => s.startsWith("=HYPERLINK"))
				? "That formula is not allowed"
				: undefined

		const { result } = h.run()

		expect(result.output).toBe(" 1004 That formula is not allowed\n")
		expect(ops(h.page)).toEqual(["sheet.write", "sheet.write"])
		expect(h.page.cells.has("0:1:0")).toBe(false)
		expect(h.page.cells.get("0:2:0")?.text).toBe("12")
		expect(h.vm.ledger.held).toBe(0)
	})

	it("flushes once 64k cells are pending, within the run", () => {
		const n = MACRO_BRIDGE_LIMITS.flushPendingCells + 10
		const h = harness(main(`Dim i As Long\nFor i = 0 To ${n - 1}\ncellset i, 0, 1\nNext`))
		const { result } = h.run()

		expect(result.outcome).toBe("done")

		const sizes = h.page.log.map(call => (call.op === "sheet.write" ? call.cells.rows.length : -1))

		expect(sizes).toEqual([MACRO_BRIDGE_LIMITS.flushPendingCells, 10])
		expect(h.client.stats.cellsWritten).toBe(n)
	})

	it("sends a full batch of text cells within the message cap, whatever the ledger costs", () => {
		const n = MACRO_BRIDGE_LIMITS.flushPendingCells
		const h = harness(main(`Dim i As Long\nFor i = 0 To ${n - 1}\ncellset i, 0, "Customer name 1234567890 abcde"\nNext`))
		const { result } = h.run()

		expect(result.outcome).toBe("done")

		const writes = h.page.log.filter(call => call.op === "sheet.write")

		expect(writes.map(call => call.cells.rows.length)).toEqual([n])

		for (const call of writes) {
			expect(macroMessageBytes(call)).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.messageBytes)
		}
	})

	it("seals a batch before its message passes half the cap", () => {
		const text = "x".repeat(200)
		const n = 30_000
		const h = harness(main(`Dim i As Long, s As String\ns = "${text}"\nFor i = 0 To ${n - 1}\ncellset i, 0, s\nNext`))
		const { result } = h.run()

		expect(result.outcome).toBe("done")

		const writes = h.page.log.filter(call => call.op === "sheet.write")

		expect(writes.length).toBeGreaterThan(1)
		expect(writes.reduce((total, call) => total + call.cells.rows.length, 0)).toBe(n)

		for (const call of writes) {
			expect(macroMessageBytes(call)).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.messageBytes / 2 + 4096)
		}
	})

	it("keeps one pending batch per sheet, so writes alternating between sheets go in one flush", () => {
		const h = harness(main("Dim i As Long\nFor i = 0 To 99\nsheetset 0, i, 0, i\nsheetset 1, i, 0, i\nNext"))
		const { result, end } = h.run()

		expect(result.outcome).toBe("done")
		expect(end).toEqual({})
		expect(h.page.log.map(call => (call.op === "sheet.write" ? [call.sheet, call.cells.rows.length] : call.op))).toEqual([
			[0, 100],
			[1, 100]
		])
		expect(h.page.cells.get("1:99:0")?.number).toBe(99)
		expect(h.vm.ledger.held).toBe(0)
	})

	it("raises a refused write at the statement that flushed it, still sends the flush's other writes, and then flushes that sheet's writes at their own statement", () => {
		const h = harness(
			main(
				[
					"On Error Resume Next",
					"sheetset 0, 0, 0, 1",
					"sheetset 1, 0, 0, 1",
					"Debug.Print Err.Number",
					"Debug.Print cellget(5, 5)",
					"Debug.Print Err.Number",
					"Err.Clear",
					"sheetset 0, 1, 0, 1",
					"Debug.Print Err.Number",
					"Err.Clear",
					"sheetset 1, 1, 0, 1",
					"Debug.Print Err.Number"
				].join("\n")
			)
		)

		h.page.refuse = call => (call.op === "sheet.write" && call.sheet === 0 ? "The sheet is protected" : undefined)

		const { result, end } = h.run()

		expect(result.output).toBe(" 0 \n 1004 \n 1004 \n 0 \n")
		// The read was not made; sheet 1's write went with the refused one; the later sheet 0 write went at its statement.
		expect(h.page.log.map(call => (call.op === "sheet.write" ? call.sheet : call.op))).toEqual([0, 1, 0, 1])
		expect(h.page.cells.get("1:0:0")?.number).toBe(1)
		expect(end).toEqual({})
		expect(h.client.stats.cellsRead).toBe(0)
		expect(h.vm.ledger.held).toBe(0)
	})

	it("sends every write of the run-end flush after a refusal, and reports the refusal with the run", () => {
		const h = harness(main("sheetset 0, 0, 0, 1\nsheetset 1, 0, 0, 2"))

		h.page.refuse = call => (call.op === "sheet.write" && call.sheet === 0 ? "The sheet is protected" : undefined)

		const { result, end } = h.run()

		expect(result.outcome).toBe("done")
		expect(end).toEqual({ refused: "The sheet is protected" })
		expect(h.page.cells.get("1:0:0")?.number).toBe(2)
	})

	it("keeps pending writes after a host budget the client enforced", () => {
		const h = harness(main(`cellset 0, 0, 1\nfindit ${MACRO_BRIDGE_LIMITS.findLimitPerCall + 1}`))
		const { result } = h.run()

		expect(result.termination).toBe("hostBudget")
		expect(ops(h.page)).toEqual(["sheet.write"])
		expect(h.page.cells.get("0:0:0")?.number).toBe(1)
	})

	it("reports the run-end flush it drops when the run's call budget has no room left for it", () => {
		const exhausted = harness(main(`Dim i As Long\nFor i = 1 To ${MACRO_BRIDGE_LIMITS.callsPerRun}\nstat "x"\nNext\ncellset 0, 0, 1`))
		const done = exhausted.run()

		expect(done.result.outcome).toBe("done")
		expect(done.end.terminated?.reason).toBe("hostBudget")
		expect(exhausted.page.cells.has("0:0:0")).toBe(false)
		expect(exhausted.client.pendingWrites).toBe(0)
		expect(exhausted.vm.ledger.held).toBe(0)

		// Past the budget the client ends the run; the writes it kept are reported dropped too.
		const over = harness(main('cellset 0, 0, 1\nDo\nstat "x"\nLoop'))
		const stopped = over.run()

		expect(stopped.result.termination).toBe("hostBudget")
		expect(stopped.end.terminated?.reason).toBe("hostBudget")
		expect(over.page.log.length).toBe(MACRO_BRIDGE_LIMITS.callsPerRun)
		expect(over.page.cells.has("0:0:0")).toBe(false)
		expect(over.vm.ledger.held).toBe(0)
	})

	it("flushes before a dialog and another document call, never before a status update", () => {
		const h = harness(main('cellset 0, 0, 1\nstat "working"\nDebug.Print msg("hi")\ncellset 1, 0, 1\nrename\ncellset 2, 0, 2'))
		const { result } = h.run()

		expect(result.output).toBe(" 1 \n")
		expect(ops(h.page)).toEqual(["status", "sheet.write", "dialog.msgbox", "sheet.write", "sheet.command", "sheet.write"])
	})

	it("keeps pending writes after a Stop statement and drops them after a host budget", () => {
		const stopped = harness(main("cellset 0, 0, 1\nStop"))

		expect(stopped.run().result.termination).toBe("stopStatement")
		expect(ops(stopped.page)).toEqual(["sheet.write"])

		const budget = harness(main('cellset 0, 0, 1\nDebug.Print msg("x")\ncellset 1, 0, 1\nrename'))

		budget.page.terminate = call =>
			call.op === "sheet.command" ? { outcome: "terminated", reason: "hostBudget", message: "too much" } : undefined

		const { result } = budget.run()

		expect(result.termination).toBe("hostBudget")
		expect(ops(budget.page)).toEqual(["sheet.write", "dialog.msgbox", "sheet.write", "sheet.command"])
		expect(budget.vm.ledger.held).toBe(0)
	})
})

describe("macro bridge client: one outstanding request", () => {
	it("never sends a second call before the reply, and refuses a request that is not the VM's", () => {
		const h = harness(main("Debug.Print cellget(0, 0)"))

		h.client.beginRun(h.vm.ledger)

		let step = h.vm.start(procedureIndex(h.vm, "Main"))

		// A slice may end on time before the call on a loaded runner.
		while (step.kind === "yield") step = h.vm.step()

		expect(step.kind).toBe("host")

		const request = step.kind === "host" ? step.request : undefined

		expect(() => h.client.send({})).toThrow()

		const message = h.client.send(request)

		expect(message.type).toBe("call")
		expect(() => h.client.send(request)).toThrow()
		expect(h.client.receive({ seq: 999, bytes: 0, reply: { outcome: "ok", result: {} } }).kind).toBe("resume")
		expect(h.client.receive({ seq: 0, bytes: 0, reply: { outcome: "ok", result: {} } })).toEqual({ kind: "protocol" })
	})

	it("ends the run untrappably on a reply to another call, an invalid reply or a page termination", () => {
		const shifted = harness(main('On Error Resume Next\nDebug.Print cellget(0, 0)\nDebug.Print "after"'))

		shifted.page.seqShift = 1
		expect(shifted.run().result.termination).toBe("protocol")

		const terminated = harness(main('On Error Resume Next\nDebug.Print cellget(0, 0)\nDebug.Print "after"'))

		terminated.page.terminate = () => ({ outcome: "terminated", reason: "hostTime", message: "slow" })

		const { result } = terminated.run()

		expect(result.termination).toBe("hostTime")
		expect(result.output).toBe("")
	})

	it("answers protocol when a reply arrives with nothing outstanding", () => {
		expect(new MacroBridgeClient().receive({ seq: 0, bytes: 0, reply: { outcome: "ok", result: {} } })).toEqual({ kind: "protocol" })
	})
})

describe("macro bridge client: reply-size charging", () => {
	it("charges every reply of a ticket by its declared size, flush acknowledgements included", () => {
		const base = harness(main("cellset 0, 0, 1\nDebug.Print cellget(0, 0)"))
		const baseRun = base.run().result

		const big = harness(main("cellset 0, 0, 1\nDebug.Print cellget(0, 0)"))

		big.page.declare = (call, bytes) => (call.op === "sheet.write" ? 2_000_000 : bytes)

		const bigRun = big.run().result

		expect(bigRun.outcome).toBe("done")
		expect(bigRun.ledgerPeak - baseRun.ledgerPeak).toBeGreaterThanOrEqual(1_900_000)

		const capped = harness(main("cellset 0, 0, 1\nDebug.Print cellget(0, 0)"), 1_000_000)

		capped.page.declare = (call, bytes) => (call.op === "sheet.write" ? 2_000_000 : bytes)
		expect(capped.run().result.termination).toBe("memory")
	})

	it("holds each reply of a multi-message read as it arrives, and stops at the first that does not fit", () => {
		const h = harness(main("Debug.Print rangesum(0, 0, 255999, 0)"), 3_000_000)

		h.page.fill = (_sheet, _row, col) => (col === 0 ? { kind: MACRO_CELL.STRING, number: 0, text: "abcdefghij" } : undefined)

		const { result } = h.run()

		expect(result.termination).toBe("memory")
		expect(ops(h.page)).toEqual(["sheet.read"])
		expect(h.vm.ledger.held).toBe(0)
	})

	it("sends the writes a ticket did not get to after a reply that does not fit, when the run keeps its changes", () => {
		const h = harness(main("sheetset 0, 0, 0, 1\nsheetset 1, 0, 0, 2\nDebug.Print cellget(0, 0)"), 1_000_000)

		h.page.declare = (call, bytes) => (call.op === "sheet.write" && call.sheet === 0 ? 2_000_000 : bytes)

		const { result } = h.run()

		expect(result.termination).toBe("memory")
		expect(h.page.log.map(call => (call.op === "sheet.write" ? call.sheet : call.op))).toEqual([0, 1])
		expect(h.page.cells.get("1:0:0")?.number).toBe(2)
		expect(h.vm.ledger.held).toBe(0)
	})

	it("refuses a reply larger than its declared size, and an invalid size", () => {
		const under = harness(main("Debug.Print cellget(0, 0)"))

		under.page.declare = () => 10
		expect(under.run().result.termination).toBe("protocol")

		const negative = harness(main("cellset 0, 0, 1\nDebug.Print cellget(0, 0)"))

		negative.page.declare = (call, bytes) => (call.op === "sheet.write" ? -1 : bytes)
		expect(negative.run().result.termination).toBe("protocol")

		// A refusal's reason and a termination's message count too.
		const reason = harness(main("On Error Resume Next\nDebug.Print cellget(0, 0)"))

		reason.page.refuse = () => "x".repeat(10_000)
		reason.page.declare = () => 100
		expect(reason.run().result.termination).toBe("protocol")

		const message = harness(main("Debug.Print cellget(0, 0)"))

		message.page.terminate = () => ({ outcome: "terminated", reason: "stop", message: "x".repeat(10_000) })
		message.page.declare = () => 100
		expect(message.run().result.termination).toBe("protocol")
	})

	it("sends no run-end flush after a page termination the VM never decoded", () => {
		const ended = harness(main('cellset 0, 0, 1\nstat "x"'), 1_000_000)

		ended.page.terminate = call => (call.op === "status" ? { outcome: "terminated", reason: "hostTime", message: "slow" } : undefined)
		ended.page.declare = (call, bytes) => (call.op === "status" ? 2_000_000 : bytes)

		const { result, end } = ended.run()

		expect(result.termination).toBe("memory")
		expect(end).toEqual({})
		expect(ops(ended.page)).toEqual(["status"])
		expect(ended.vm.ledger.held).toBe(0)

		// The user's Stop keeps the changes so far.
		const stopped = harness(main('cellset 0, 0, 1\nstat "x"'), 1_000_000)

		stopped.page.terminate = call => (call.op === "status" ? { outcome: "terminated", reason: "stop", message: "stopped" } : undefined)
		stopped.page.declare = (call, bytes) => (call.op === "status" ? 2_000_000 : bytes)
		expect(stopped.run().result.termination).toBe("memory")
		expect(ops(stopped.page)).toEqual(["status", "sheet.write"])
	})

	it("sends the writes but no status line at the end of a stopped run", () => {
		const h = harness(main('cellset 0, 0, 1\nstatusline "x"\nfindit 5'))

		// The line rides in front of the write and the search, and its answer is the stop: the write is sent again, the line is not.
		h.page.terminate = call => (call.op === "status" ? { outcome: "terminated", reason: "stop", message: "stopped" } : undefined)

		const { result, end } = h.run()

		expect(result.termination).toBe("stop")
		expect(end).toEqual({})
		expect(ops(h.page)).toEqual(["status", "sheet.write"])
		expect(h.vm.ledger.held).toBe(0)
	})

	it("sends the run-end writes behind a status line that the user's Stop answered, not one any other end did", () => {
		for (const reason of ["stop", "hostTime"] as const) {
			const h = harness(main('cellset 0, 0, 1\nstatusline "x"'))

			h.page.terminate = call => (call.op === "status" ? { outcome: "terminated", reason, message: "over" } : undefined)

			const { result, end } = h.run()

			expect(result.outcome).toBe("done")
			expect(end.terminated?.reason).toBe(reason)
			expect(ops(h.page)).toEqual(reason === "stop" ? ["status", "sheet.write"] : ["status"])
			expect(h.vm.ledger.held).toBe(0)
		}
	})

	it("sizes messages in UTF-16 units apart from the ledger's costs", () => {
		expect(macroMessageBytes("abc")).toBe(macroMessageStringBytes(3))
		expect(macroMessageStringBytes(100) - macroMessageStringBytes(0)).toBe(200)
		expect(macroMessageBytes("x".repeat(1000))).toBeLessThan(macroReplyBytes("x".repeat(1000)))

		// A read band of 64k cells of 100-character text is one message.
		const cells = MACRO_BRIDGE_LIMITS.cellsPerRead
		const band = {
			outcome: "ok",
			result: {
				rows: cells,
				cols: 1,
				kinds: new Uint8Array(cells),
				numbers: new Float64Array(cells),
				strings: Array.from({ length: cells }, () => "y".repeat(100))
			}
		}

		expect(macroMessageBytes(band)).toBeLessThanOrEqual(MACRO_BRIDGE_LIMITS.messageBytes)
	})

	it("sizes replies conservatively and refuses data nested too deep", () => {
		expect(macroReplyBytes("abc")).toBeGreaterThanOrEqual(6)
		expect(macroReplyBytes(new Float64Array(1000))).toBeGreaterThanOrEqual(8000)
		expect(macroReplyBytes({ a: ["x".repeat(100)] })).toBeGreaterThan(200)

		let deep: unknown = 1

		for (let i = 0; i < 20; i++) {
			deep = [deep]
		}

		expect(macroReplyBytes(deep)).toBe(Infinity)
	})

	it("charges a view the whole buffer it shares, and refuses data a structured clone carries but the walk cannot size", () => {
		const backing = new Float64Array(1_000_000)

		expect(macroReplyBytes(backing.subarray(0, 1))).toBeGreaterThanOrEqual(backing.byteLength)
		expect(macroMessageBytes(new DataView(backing.buffer, 0, 1))).toBeGreaterThanOrEqual(backing.byteLength)
		expect(macroReplyBytes(new ArrayBuffer(16))).toBe(Infinity)
		expect(macroReplyBytes({ a: new Map([["k", "x".repeat(1000)]]) })).toBe(Infinity)
		expect(macroReplyBytes([new Set(["x"])])).toBe(Infinity)
		expect(macroReplyBytes(new Date(0))).toBe(Infinity)
		expect(macroReplyBytes(/x/u)).toBe(Infinity)
		expect(macroReplyBytes(new Blob(["x"]))).toBe(Infinity)
		expect(
			macroMessageBytes(
				new (class Point {
					x = 1
				})()
			)
		).toBe(Infinity)
		expect(macroReplyBytes(Object.assign(Object.create(null) as object, { a: 1 }))).toBeLessThan(Infinity)
	})
})

describe("macro bridge client: read cache", () => {
	it("fetches a tile once and serves the cells of that tile from the cache", () => {
		const h = harness(main("Debug.Print cellget(0, 0); cellget(63, 31); cellget(10, 10); cellget(64, 0)"))

		h.page.cells.set("0:63:31", { kind: MACRO_CELL.NUMBER, number: 5, text: "" })

		const { result } = h.run()

		expect(result.output).toBe(" 0  5  0  0 \n")
		expect(h.page.log).toEqual([
			{ op: "sheet.read", sheet: 0, range: { startRow: 0, startCol: 0, endRow: 63, endCol: 31 }, what: "values" },
			{ op: "sheet.read", sheet: 0, range: { startRow: 64, startCol: 0, endRow: 127, endCol: 31 }, what: "values" }
		])
		expect(h.client.cachedTiles).toBe(0)
		expect(h.vm.ledger.held).toBe(0)
	})

	it("serves cached cells until a write is pending, and drops the cache after a call that changes the document", () => {
		const h = harness(
			main(
				"Debug.Print cellget(1, 1)\nDebug.Print cellget(2, 2)\ncellset 0, 0, 1\nDebug.Print cellget(1, 1)\nDebug.Print cellget(1, 1)\nDebug.Print cellget(2, 2)\nrename\nDebug.Print cellget(1, 1)"
			)
		)

		h.run()
		// The read after the write flushes, which drops the tile, so it reads the cell only, as do the next few reads of
		// the tile and those after the command.
		expect(h.page.log.map(call => (call.op === "sheet.read" ? call.range.endRow - call.range.startRow + 1 : call.op))).toEqual([
			64,
			"sheet.write",
			1,
			1,
			1,
			"sheet.command",
			1
		])
	})

	it("flushes before every values read while a write is pending, and a flush drops every values tile", () => {
		const h = harness(
			main(
				"Debug.Print cellget(1, 1); cellget(200, 40)\ncellset 0, 0, 7\nDebug.Print cellget(2, 2)\ncellset 3, 3, 8\nDebug.Print cellget(3, 3)\nDebug.Print cellget(4, 4); cellget(200, 40)"
			)
		)

		h.page.cells.set("0:2:2", { kind: MACRO_CELL.NUMBER, number: 9, text: "" })

		const { result } = h.run()

		expect(result.output).toBe(" 0  0 \n 9 \n 8 \n 0  0 \n")
		// cellget(2, 2): a flush, which drops the cached tile, so the cell only. cellget(3, 3): a flush; a flush dropped
		// the tile before, so the cell only. cellget(4, 4) and cellget(200, 40): nothing pending, but the first flush
		// dropped both tiles, so the cells only.
		expect(h.page.log.map(call => (call.op === "sheet.read" ? call.range : call.op))).toEqual([
			{ startRow: 0, startCol: 0, endRow: 63, endCol: 31 },
			{ startRow: 192, startCol: 32, endRow: 255, endCol: 63 },
			"sheet.write",
			{ startRow: 2, startCol: 2, endRow: 2, endCol: 2 },
			"sheet.write",
			{ startRow: 3, startCol: 3, endRow: 3, endCol: 3 },
			{ startRow: 4, startCol: 4, endRow: 4, endCol: 4 },
			{ startRow: 200, startCol: 40, endRow: 200, endCol: 40 }
		])
		expect(h.vm.ledger.held).toBe(0)
	})

	it("never serves a cell a spill covers, grows into or leaves from a tile cached before a write elsewhere", () => {
		// C1 = SEQUENCE(A1) spills C1:C(A1); Sheet2!A1 sizes a spill in column E the same way. The spilled cells hold
		// no formula, so only a flush and a fresh read see them change.
		const h = harness(
			main(
				[
					"Debug.Print cellget(79, 2); cellget(149, 2); cellget(9, 4)",
					"cellset 0, 0, 10",
					"Debug.Print cellget(79, 2)",
					"cellset 0, 0, 200",
					'cellentry 1, 0, "=1"',
					"Debug.Print cellget(149, 2)",
					"sheetset 1, 0, 0, 20",
					"Debug.Print cellget(9, 4)"
				].join("\n")
			)
		)

		h.page.cells.set("0:0:0", { kind: MACRO_CELL.NUMBER, number: 100, text: "" })
		h.page.fill = (sheet, row, col) => {
			const size =
				sheet === 0 && col === 2 ? h.page.cells.get("0:0:0") : sheet === 0 && col === 4 ? h.page.cells.get("1:0:0") : undefined

			return size !== undefined && row < size.number ? { kind: MACRO_CELL.NUMBER, number: row + 1, text: "" } : undefined
		}

		const { result } = h.run()

		// Shrunk by a pending write (Excel: Empty), grown by a flushed one, grown by a write to another sheet.
		expect(result.output).toBe(" 80  0  0 \n 0 \n 150 \n 10 \n")
		expect(h.vm.ledger.held).toBe(0)
	})

	it("flushes before each read of a read-then-write loop, fetching each tile whole once", () => {
		const n = 3000
		const h = harness(main(`Dim i As Long\nFor i = 0 To ${n - 1}\ncellset i, 1, cellget(i, 0) * 2\nNext`))

		h.page.fill = (_sheet, row, col) => (col === 0 ? { kind: MACRO_CELL.NUMBER, number: row, text: "" } : undefined)

		const { result } = h.run()
		const tiles = Math.ceil(n / 64)

		expect(result.outcome).toBe("done")
		expect(h.page.cells.get("0:2999:1")?.number).toBe(5998)
		expect(h.client.stats.cellsWritten).toBe(n)
		// A tile the first time a row of it is read, the cell alone after that (a flush drops the tile).
		expect(h.client.stats.cellsRead).toBe(tiles * 64 * 32 + n - tiles)
		// A read per row, a flush before each but the first, and the run-end flush.
		expect(h.client.stats.calls).toBe(2 * n)
	})

	it("reads only the cell, not its tile, when a counter loop flushes the same cell every time", () => {
		const h = harness(main("Dim i As Long\nFor i = 1 To 100\ncellset 0, 0, cellget(0, 0) + 1\nNext\nDebug.Print cellget(0, 0)"))
		const { result } = h.run()

		expect(result.output).toBe(" 100 \n")
		expect(h.client.stats.cellsRead).toBeLessThanOrEqual(2 * 64 * 32 + 100)
	})

	// Loops that change the document every iteration, by the kinds of read and the cells they read per iteration.
	it.each([
		{ name: "two reads and a write", body: "cellset i, 2, cellget(i, 0) + cellget(i, 1)", kinds: 1, reads: 2 },
		{ name: "a read and a format command", body: "x = cellget(i, 0)\npaint i, 0", kinds: 1, reads: 1 },
		{ name: "a read and a formula", body: 'x = cellget(i, 0)\ncellentry i, 1, "=1"', kinds: 1, reads: 1 },
		{
			name: "twelve reads and a write",
			body: "x = 0\nFor c = 0 To 11\nx = x + cellget(i, c)\nNext\ncellset i, 12, x",
			kinds: 1,
			reads: 12
		},
		{
			name: "value, formula and format reads and a format command",
			body: "x = cellget(i, 0)\ns = formulaget(i, 0)\nz = fontsize(i, 0)\npaint i, 0",
			kinds: 3,
			reads: 3
		},
		{ name: "a read and a row deletion from the bottom", body: "x = cellget(2999 - i, 0)\ndeleterow 2999 - i", kinds: 1, reads: 1 }
	])("fetches each tile whole once in a loop of $name", ({ body, kinds, reads }) => {
		const n = 3000
		const h = harness(main(`Dim i As Long, c As Long, x, s, z\nFor i = 0 To ${n - 1}\n${body}\nNext`))
		const { result } = h.run()

		expect(result.outcome).toBe("done")
		expect(h.client.stats.cellsRead).toBeLessThanOrEqual(kinds * Math.ceil(n / 64) * 64 * 32 + reads * n)
		// A call per read at most, and one per change.
		expect(h.client.stats.calls).toBeLessThanOrEqual((reads + 1) * n)
	})

	it("goes back to whole tiles once enough cells of a dropped tile were read without a change", () => {
		const tiles = 10
		const h = harness(
			main(
				`Dim i As Long, x\nFor i = 0 To ${tiles - 1}\nx = cellget(i * 64, 0)\nNext\ncellset 0, 5, 1\nmsg "x"\nFor i = 0 To ${tiles * 64 - 1}\nx = cellget(i, 0)\nNext`
			)
		)

		h.run()

		const after = h.page.log.slice(ops(h.page).indexOf("dialog.msgbox") + 1)
		const cells = after.map(call => (call.op === "sheet.read" ? call.range.endRow - call.range.startRow + 1 : 0))

		expect(cells.filter(rows => rows === 64)).toHaveLength(tiles)
		expect(cells.length / tiles).toBeGreaterThanOrEqual(48)
		expect(cells.length / tiles).toBeLessThanOrEqual(64)
	})

	it("counts the reads of a dropped tile per kind", () => {
		const h = harness(
			main(
				"Dim i As Long, x\nx = cellget(0, 0)\nx = fontsize(0, 0)\nrename\nFor i = 0 To 39\nx = cellget(i, 0)\nx = fontsize(i, 0)\nNext"
			)
		)

		h.run()
		expect(h.client.stats.cellsRead).toBe(2 * 64 * 32 + 2 * 40)
	})

	it("keeps fetching whole tiles in a loop that reads a table over for every write", () => {
		const outer = 150
		const rows = 640
		const h = harness(
			main(
				`Dim i As Long, j As Long, s\nFor i = 1 To ${outer}\ns = 0\nFor j = 0 To ${rows - 1}\ns = s + cellget(j, 0)\nNext\ncellset i, 40, s\nNext`
			)
		)

		h.page.fill = (_sheet, _row, col) => (col === 0 ? { kind: MACRO_CELL.NUMBER, number: 1, text: "" } : undefined)

		const { result } = h.run()

		expect(result.outcome).toBe("done")
		expect(h.page.cells.get(`0:${outer}:40`)?.number).toBe(rows)
		expect(h.client.stats.calls).toBeLessThanOrEqual(outer * (rows / 64 + 1))
	})

	it("reads the written cells in a loop that fetches cells and tiles in turns", () => {
		const h = harness(
			main(
				"Dim i As Long, k As Long, bad As Long\nFor k = 1 To 30\nFor i = 0 To 2 * k\nIf cellget(i, 0) <> k - 1 Then bad = bad + 1\nNext\nFor i = 0 To 63\ncellset i, 0, k\nNext\nNext\nDebug.Print bad"
			)
		)

		expect(h.run().result.output).toBe(" 0 \n")
	})

	it("lets go of the tiles it evicts", async () => {
		const h = harness(main('Dim i As Long, x\nFor i = 0 To 11\nx = cellget(i * 64, 0)\nNext\nmsg "x"'))
		const text = "x".repeat(300)

		h.page.fill = () => ({ kind: MACRO_CELL.STRING, number: 0, text })

		const replies = runToDialog(h)
		const kept = h.client.cachedTiles

		expect(replies).toHaveLength(12)
		expect(kept).toBeGreaterThan(0)
		expect(kept).toBeLessThan(12)
		await liveHeap()

		for (const reply of replies.slice(0, -kept)) {
			expectCollected(reply)
		}

		// The newest tiles are the ones kept.
		expect(replies.slice(-kept).every(reply => reply.deref() !== undefined)).toBe(true)
		h.client.discard()
		expect(h.vm.ledger.held).toBe(0)
	})

	it("lets go of the tiles a write drops", async () => {
		const h = harness(main('Dim i As Long, x\nFor i = 0 To 11\nx = cellget(i * 64, 0)\ncellentry i, 1, "=1"\nNext\nmsg "x"'))
		const replies = runToDialog(h)

		expect(replies).toHaveLength(12)
		expect(h.client.cachedTiles).toBe(0)
		await liveHeap()

		for (const reply of replies) {
			expectCollected(reply)
		}
	})

	it("drops the cache per run", () => {
		const h = harness(main("Debug.Print cellget(1, 1); cellget(2, 2)"))

		h.run()
		h.page.cells.set("0:2:2", { kind: MACRO_CELL.NUMBER, number: 9, text: "" })

		expect(h.run().result.output).toBe(" 0  9 \n")
		expect(ops(h.page)).toEqual(["sheet.read", "sheet.read"])
	})

	it("reads a range over several tiles exactly, in bands within the per-read cap", () => {
		const h = harness(main("Debug.Print rangesum(0, 0, 99, 99)\nDebug.Print rangesum(0, 0, 999, 99)"))

		h.page.cells.set("0:99:99", { kind: MACRO_CELL.NUMBER, number: 3, text: "" })
		h.page.cells.set("0:900:5", { kind: MACRO_CELL.NUMBER, number: 4, text: "" })

		expect(h.run().result.output).toBe(" 3 \n 7 \n")

		const ranges = h.page.log.map(call => (call.op === "sheet.read" ? call.range : undefined))

		expect(ranges).toEqual([
			{ startRow: 0, startCol: 0, endRow: 99, endCol: 99 },
			{ startRow: 0, startCol: 0, endRow: 639, endCol: 99 },
			{ startRow: 640, startCol: 0, endRow: 999, endCol: 99 }
		])
	})
})

describe("macro bridge client: status line", () => {
	const texts = (page: FakePage): string[] => page.log.flatMap(call => (call.op === "status" ? [call.text] : []))

	it.each([
		{ name: "reads and writes cells", body: "cellset i, 1, cellget(i, 0) * 2" },
		{ name: "writes formulas", body: 'cellentry i, 1, "=1"' }
	])("sends the latest text a few times a second with the calls of a loop that $name", ({ body }) => {
		const n = 400
		const source = main(`Dim i As Long\nFor i = 1 To ${n}\n${body}\nstatusline "Row " & i\nNext\nstatusline "Done"`)
		const h = harness(source)
		let now = 0

		// 10 ms a round trip.
		const { result } = h.run("Main", () => (now += 10))
		const sent = texts(h.page)

		expect(result.outcome).toBe("done")
		expect(sent.length).toBeGreaterThan(5)
		expect(sent.length).toBeLessThanOrEqual((2 * n * 10) / MACRO_RUN_LIMITS.heartbeatIntervalMs + 2)
		expect(sent.at(-1)).toBe("Done")
		expect(sent.slice(0, -1).every(text => text.startsWith("Row "))).toBe(true)
		expect(h.client.stats.calls).toBe(h.page.log.length)
		expect(h.vm.ledger.held).toBe(0)

		if (body.includes("cellget")) {
			expect(h.page.cells.get(`0:${n}:1`)?.number).toBe(0)
		}

		// Without a clock the text waits for a document call, a yield or the run's end.
		const plain = harness(source)

		plain.run()
		expect(texts(plain.page)).toEqual(["Done"])
	})

	it("shares its interval with the text sent between slices, and sends one text per call at most", () => {
		const h = harness(main('statusline "a"\nx = cellget(0, 0)\nstatusline "b"\nx = cellget(64, 0)\nstatusline "c"\nstat "d"'))
		const interval = MACRO_RUN_LIMITS.heartbeatIntervalMs
		const clock = [interval, 2 * interval - 1, 4 * interval]

		h.run("Main", () => clock.shift() ?? 0)
		expect(h.page.log.map(call => (call.op === "status" ? call.text : call.op))).toEqual(["a", "sheet.read", "sheet.read", "d"])

		h.client.beginRun(h.vm.ledger)
		h.client.setStatus("e")

		const message = h.client.statusMessage(interval)

		expect(message?.type === "call" && message.call.op).toBe("status")
	})

	it("raises a refusal of the call behind the text, not of the text", () => {
		const h = harness(main('On Error Resume Next\nstatusline "a"\nx = cellget(0, 0)\nDebug.Print Err.Number'))

		h.page.refuse = call => (call.op === "status" ? "no" : undefined)
		expect(h.run("Main", () => 0).result.output).toBe(" 0 \n")

		h.page.refuse = call => (call.op === "sheet.read" ? "no" : undefined)
		expect(h.run("Main", () => 0).result.output).toBe(" 1004 \n")
	})

	it("skips the text when the call budget has no room for it", () => {
		const limit = MACRO_BRIDGE_LIMITS.callsPerRun
		const h = harness(
			main(`Dim i As Long\nFor i = 1 To ${limit - 1}\ncellentry 0, 0, "=1"\nNext\nstatusline "a"\ncellentry 0, 0, "=2"`)
		)
		const { result, end } = h.run("Main", () => 0)

		expect(result.outcome).toBe("done")
		expect(end).toEqual({})
		expect(h.client.stats.calls).toBe(limit)
		expect(texts(h.page)).toEqual([])
	})
})

describe("macro bridge client: early budget checks", () => {
	it("ends the run on a find limit over the per-call cap and on the dialog cap", () => {
		const find = harness(main(`On Error Resume Next\nfindit ${MACRO_BRIDGE_LIMITS.findLimitPerCall + 1}`))

		expect(find.run().result.termination).toBe("hostBudget")
		expect(find.page.log).toEqual([])

		const sheet = harness(main("Debug.Print rangesum(0, 0, 1048575, 16383)"))

		expect(sheet.run().result.termination).toBe("hostBudget")
		expect(sheet.page.log).toEqual([])

		const dialogs = harness(main('On Error Resume Next\nDo\nmsg "x"\nLoop'))
		const { result } = dialogs.run()

		expect(result.termination).toBe("dialogs")
		expect(dialogs.page.log.length).toBe(MACRO_RUN_LIMITS.dialogs)
	})

	it("sanitizes and caps dialog and status text before it is sent", () => {
		const h = harness(main(`stat "a\u202e${"b".repeat(500)}"`))

		h.run()

		const call = h.page.log[0]

		expect(call?.op === "status" && call.text.length).toBe(MACRO_RUN_LIMITS.statusBarChars)
		expect(call?.op === "status" && call.text.includes("‮")).toBe(false)
	})
})
