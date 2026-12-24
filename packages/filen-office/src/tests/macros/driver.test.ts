import { describe, expect, it } from "vitest"
import {
	macroFitRunInit,
	type MacroPageMessage,
	type MacroProjectHost,
	type MacroReply,
	type MacroRunInit,
	type MacroSandboxMessage
} from "../../core/macros/bridge/protocol"
import type { MacroRunResult, MacroVmLimits } from "../../core/macros/lang/vm"
import { MACRO_RUN_LIMITS } from "../../core/macros/limits"
import { MacroSandboxDriver } from "../../core/macros/sandbox/driver"
import type { MacroLanguage, MacroModuleKind } from "../../core/macros/types"
import { FakeDeckHost } from "./fixtures/fakeDeckHost"
import { FakeDocxHost } from "./fixtures/fakeDocxHost"
import { FakeSheetHost } from "./fixtures/fakeSheetHost"
import { calcFixture, writerFixture } from "./uno/harness"

// The sandbox worker's driver against the fake pages of the object models' tests, through the page's messages only.

interface Page {
	answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply }
}

interface Module {
	readonly name: string
	readonly source: string
	readonly kind?: MacroModuleKind
	readonly library?: string
}

const SHEET_INIT: MacroRunInit = {
	host: "sheet",
	sheet: { active: 0, selection: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }], activeCell: { row: 0, col: 0 } }
}

class Harness {
	readonly posted: MacroSandboxMessage[] = []
	readonly tasks: (() => void)[] = []
	readonly driver: MacroSandboxDriver
	time = 0
	// Milliseconds the clock moves on every read.
	tick = 0
	private seen = 0
	private nextRun = 1

	constructor(limits?: Partial<MacroVmLimits>) {
		this.driver = new MacroSandboxDriver(
			{
				post: message => {
					this.posted.push(message)
				},
				schedule: fn => {
					this.tasks.push(fn)
				},
				now: () => (this.time += this.tick)
			},
			limits === undefined ? {} : { limits }
		)
	}

	send(message: MacroPageMessage | Record<string, unknown>): void {
		this.driver.receive(message)
	}

	load(host: MacroProjectHost, modules: string | readonly Module[], language: MacroLanguage = host === "basic" ? "basic" : "vba") {
		const specs = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules

		this.send({
			type: "load",
			host,
			language,
			modules: specs.map(m => ({
				name: m.name,
				kind: m.kind ?? "standard",
				source: m.source,
				attributes: [],
				...("library" in m && m.library !== undefined ? { library: m.library } : {})
			}))
		})

		const loaded = this.take()

		if (loaded?.type !== "loaded") {
			throw new Error("no listing")
		}

		return loaded.procedures
	}

	// Messages posted since the last take.
	drain(): MacroSandboxMessage[] {
		const out = this.posted.slice(this.seen)

		this.seen = this.posted.length

		return out
	}

	take(): MacroSandboxMessage | undefined {
		return this.drain()[0]
	}

	start(procedure: number, init: MacroRunInit): number {
		const run = this.nextRun++

		this.send({ type: "run", run, procedure, init })

		return run
	}

	// Answers calls with page and runs scheduled slices until the run's result, checking that a call is never posted
	// while another is out. hook runs after every slice.
	finish(page: Page | undefined, hook: () => void = () => undefined): { result: MacroRunResult; heartbeats: number; calls: number } {
		let heartbeats = 0
		let calls = 0

		for (let guard = 0; guard < 1_000_000; guard++) {
			const messages = this.drain()
			const outstanding = messages.filter(m => m.type === "call")

			expect(outstanding.length).toBeLessThanOrEqual(1)

			for (const message of messages) {
				if (message.type === "heartbeat") {
					heartbeats++
				} else if (message.type === "done") {
					expect(messages.at(-1)).toBe(message)

					return { result: message.result, heartbeats, calls }
				}
			}

			const call = outstanding[0]

			if (call !== undefined) {
				calls++
				expect(this.tasks).toHaveLength(0)

				if (page === undefined) {
					throw new Error("unexpected call")
				}

				this.send({ type: "reply", ...page.answer(call) })
				continue
			}

			const task = this.tasks.shift()

			if (task === undefined) {
				throw new Error("the run is stuck")
			}

			task()
			hook()
		}

		throw new Error("the run did not end")
	}

	lines(result: MacroRunResult): string[] {
		return result.output.split("\n").slice(0, -1)
	}
}

function procedureOf(procedures: readonly { index: number; name: string }[], name: string): number {
	const found = procedures.find(p => p.name.toLowerCase() === name.toLowerCase())

	if (found === undefined) {
		throw new Error(`no procedure ${name}`)
	}

	return found.index
}

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

describe("macro sandbox driver: each host", () => {
	it("runs a VBA project with Excel's model", () => {
		const h = new Harness()
		const page = new FakeSheetHost()
		const procedures = h.load("excel", main('Range("A1").Value = 5\nDebug.Print Range("A1").Value + 1'))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result, calls } = h.finish(page)

		expect(result.outcome).toBe("done")
		expect(h.lines(result)).toEqual([" 6 "])
		expect(page.get(0, 0)?.number).toBe(5)
		expect(calls).toBeGreaterThan(0)
	})

	it("runs a VBA project with Word's model", () => {
		const h = new Harness()
		const procedures = h.load("word", main("Debug.Print ActiveDocument.Range(0, 5).Text"))

		h.start(procedureOf(procedures, "Main"), { host: "docx" })

		const { result } = h.finish(new FakeDocxHost())

		expect(result.outcome).toBe("done")
		expect(h.lines(result)).toEqual(["Hello"])
	})

	it("starts Word's Selection at the page's selection and takes the story's length from it", () => {
		const h = new Harness()
		const page = new FakeDocxHost()
		const procedures = h.load(
			"word",
			'Sub Main()\nSelection.TypeText "there"\nEnd Sub\nSub Where()\nDebug.Print Selection.Start; Selection.End\nEnd Sub'
		)

		h.start(procedureOf(procedures, "Main"), { host: "docx", docx: { length: 29, selection: { from: 6, to: 11 } } })
		expect(h.finish(page).result.outcome).toBe("done")
		expect(page.log).toEqual([{ op: "docx.replace", story: "main", from: 6, to: 11, text: "there" }])

		// Without a selection: the start of the story.
		h.start(procedureOf(procedures, "Where"), { host: "docx", docx: { length: 29 } })
		expect(h.lines(h.finish(page).result)).toEqual([" 0  0 "])
		expect(page.reads()).toBe(0)

		// The Basic model on a text document has no use for it.
		const basic = new Harness()
		const listed = basic.load("basic", main("Debug.Print TypeName(ThisComponent)"))

		basic.start(procedureOf(listed, "Main"), { host: "docx", docx: { length: 5, selection: { from: 1, to: 2 } } })
		expect(basic.finish(writerFixture()).result.outcome).toBe("done")
	})

	it("hands the workbook's digit width to the model, and refuses one no font has", () => {
		const h = new Harness()
		const index = procedureOf(h.load("excel", main("Debug.Print Columns(1).ColumnWidth")), "Main")
		const init = (digitPx: unknown): MacroRunInit =>
			({ host: "sheet", sheet: { ...SHEET_INIT.sheet!, digitPx } }) as unknown as MacroRunInit

		h.start(index, init(8))
		expect(h.lines(h.finish(new FakeSheetHost()).result)).toEqual([" 7.38 "])

		for (const digitPx of [0, 7.5, -1, "8", Number.NaN, 100_000]) {
			h.start(index, init(digitPx))
			expect(h.finish(undefined).result.termination).toBe("protocol")
		}
	})

	it("refuses a Word selection outside its story", () => {
		const h = new Harness()
		const index = procedureOf(h.load("word", main("")), "Main")

		for (const docx of [
			7,
			{},
			{ length: -1 },
			{ length: 1.5 },
			{ length: 10, selection: 3 },
			{ length: 10, selection: { from: 0 } },
			{ length: 10, selection: { from: -1, to: 2 } },
			{ length: 10, selection: { from: 4, to: 2 } },
			{ length: 10, selection: { from: 4, to: 11 } },
			{ length: 10, selection: { from: 0.5, to: 2 } }
		]) {
			h.start(index, { host: "docx", docx } as unknown as MacroRunInit)
			expect(h.finish(undefined).result.termination).toBe("protocol")
		}
	})

	it("keeps the document's state in an init with a name cut to its limit", () => {
		const docx = { length: 10, selection: { from: 2, to: 4 } }

		expect(macroFitRunInit({ host: "docx", workbookName: "n".repeat(5000), docx })).toEqual({
			host: "docx",
			workbookName: "n".repeat(4096),
			docx
		})
	})

	it("runs a VBA project with PowerPoint's model", () => {
		const h = new Harness()
		const page = new FakeDeckHost()
		const procedures = h.load("powerpoint", main("Debug.Print ActivePresentation.Slides.Count"))

		h.start(procedureOf(procedures, "Main"), { host: "deck" })

		const { result } = h.finish(page)

		expect(result.outcome).toBe("done")
		expect(h.lines(result)).toEqual([` ${String(page.slides.length)} `])
	})

	it("runs a LibreOffice Basic project with the UNO subset, on a spreadsheet and a text document", () => {
		const calc = new Harness()
		const sheet = calc.load("basic", main("Debug.Print ThisComponent.Sheets.getByIndex(0).getCellByPosition(0, 0).Value"))

		calc.start(procedureOf(sheet, "Main"), { host: "sheet" })

		const fromCalc = calc.finish(calcFixture()).result

		expect(fromCalc.outcome).toBe("done")
		expect(calc.lines(fromCalc)).toEqual([" 1 "])

		const writer = new Harness()
		const text = writer.load("basic", main("Debug.Print TypeName(ThisComponent)"))

		writer.start(procedureOf(text, "Main"), { host: "docx" })

		const fromWriter = writer.finish(writerFixture()).result

		expect(fromWriter.outcome).toBe("done")
		expect(writer.lines(fromWriter)).toHaveLength(1)
	})

	it("lists each LibreOffice Basic procedure with its module's library, and runs the one listed", () => {
		const h = new Harness()
		const listed = h.load("basic", [
			{ name: "Module1", library: "Standard", source: 'Sub Main()\nDebug.Print "Standard"\nEnd Sub' },
			{ name: "Module1", library: "Lib2", source: 'Sub Main()\nDebug.Print "Lib2"\nEnd Sub\nSub Only2()\nEnd Sub' }
		])

		expect(listed.map(procedure => [procedure.library, procedure.module, procedure.name])).toEqual([
			["Standard", "Module1", "Main"],
			["Lib2", "Module1", "Main"],
			["Lib2", "Module1", "Only2"]
		])

		const second = listed.find(procedure => procedure.library === "Lib2" && procedure.name === "Main")

		if (second === undefined) throw new Error("not listed")

		h.start(second.index, { host: "deck" })

		const result = h.finish(new FakeDeckHost()).result

		expect(h.lines(result)).toEqual(["Lib2"])
	})

	it("runs a LibreOffice Basic project in a presentation, where ThisComponent has no document members", () => {
		const impress = new Harness()
		const listed = impress.load("basic", [
			{
				name: "Module1",
				source: 'Sub Main()\nDebug.Print "Hi"\nEnd Sub\nSub Pages()\nDebug.Print ThisComponent.Sheets.Count\nEnd Sub'
			}
		])

		impress.start(procedureOf(listed, "Main"), { host: "deck" })

		const plain = impress.finish(new FakeDeckHost()).result

		expect(plain.outcome).toBe("done")
		expect(impress.lines(plain)).toEqual(["Hi"])

		impress.start(procedureOf(listed, "Pages"), { host: "deck" })

		const members = impress.finish(new FakeDeckHost()).result

		expect(members.outcome).toBe("error")
		expect(members.error?.number).toBe(438)
	})

	it("reports a write the page refuses at the run's end as error 1004 of the entry procedure", () => {
		const h = new Harness()
		const sheet = new FakeSheetHost()
		const page: Page = {
			answer: message => {
				if (message.type === "call" && message.call.op === "sheet.write") {
					const reply: MacroReply = { outcome: "refused", reason: "The cell is protected" }

					return { seq: message.seq, bytes: 1000, reply }
				}

				return sheet.answer(message)
			}
		}
		const procedures = h.load("excel", main('Range("A1").Value = 1'))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(page)

		expect(result.outcome).toBe("error")
		expect(result.error).toMatchObject({ number: 1004, description: "The cell is protected", module: "Module1", procedure: "Main" })
	})

	it("answers a dialog through one call and goes on with its answer", () => {
		const h = new Harness()
		const page = new FakeSheetHost()

		page.answers.push(6)

		const procedures = h.load("excel", main('Debug.Print MsgBox("Go?", vbYesNo)'))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(page)

		expect(h.lines(result)).toEqual([" 6 "])
		expect(page.dialogs).toHaveLength(1)
	})
})

describe("macro sandbox driver: the project", () => {
	it("lists the procedures the Run list offers", () => {
		const h = new Harness()
		const procedures = h.load("excel", [
			{
				name: "Module1",
				source: "Sub Shown()\nEnd Sub\nPrivate Sub Hidden()\nEnd Sub\nSub Args(x)\nEnd Sub\nFunction F()\nEnd Function"
			},
			{ name: "Module2", source: "Option Private Module\nSub Internal()\nEnd Sub" },
			{ name: "ThisWorkbook", kind: "document", source: "Private Sub Workbook_Open()\nEnd Sub" },
			{ name: "Class1", kind: "class", source: "Public Sub Method()\nEnd Sub" }
		])

		expect(procedures.map(p => `${p.module}.${p.name}`)).toEqual(["Module1.Shown", "ThisWorkbook.Workbook_Open"])
		expect(procedures.every(p => p.notRunnable === undefined)).toBe(true)
	})

	it("lists a module that did not compile with the reason", () => {
		const h = new Harness()
		const procedures = h.load("excel", [
			{ name: "Module1", source: main("") },
			{ name: "Broken", source: "Option Explicit\nSub Main2()\nx = 1\nEnd Sub" }
		])
		const broken = procedures.find(p => p.module === "Broken")

		expect(procedures.find(p => p.module === "Module1")?.notRunnable).toBeUndefined()
		expect(broken?.notRunnable).toEqual(expect.any(String))
	})

	it("keeps module state between runs, and End resets it", () => {
		const h = new Harness()
		const page = new FakeSheetHost()
		const procedures = h.load("excel", "Dim n As Long\nSub Main()\nn = n + 1\nDebug.Print n\nEnd Sub\nSub Reset()\nEnd\nEnd Sub")
		const run = (name: string): string[] => {
			h.start(procedureOf(procedures, name), SHEET_INIT)

			return h.lines(h.finish(page).result)
		}

		expect(run("Main")).toEqual([" 1 "])
		expect(run("Main")).toEqual([" 2 "])
		run("Reset")
		expect(run("Main")).toEqual([" 1 "])
	})

	it("loads one project per frame", () => {
		const h = new Harness()

		h.load("excel", main("Debug.Print 1"))
		h.send({ type: "load", host: "excel", language: "vba", modules: [] })
		expect(h.drain()).toEqual([])
	})

	it("lists nothing for a load whose model does not fit its language or whose modules are malformed", () => {
		expect(new Harness().load("basic", main(""), "vba")).toEqual([])
		expect(new Harness().load("excel", main(""), "basic")).toEqual([])

		const h = new Harness()

		h.send({ type: "load", host: "excel", language: "vba", modules: [{ name: "M", kind: "macro", source: "", attributes: [] }] })
		expect(h.take()).toEqual({ type: "loaded", procedures: [] })
	})
})

describe("macro sandbox driver: limits", () => {
	const LOOP = main("Do\nLoop")

	it("stops a run mid-way at the page's stop, untrappably", () => {
		const h = new Harness({ sliceInstructions: 1000 })
		const procedures = h.load("excel", "Sub Main()\nOn Error Resume Next\nDo\nLoop\nEnd Sub")
		let slices = 0

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(undefined, () => {
			if (++slices === 3) {
				h.send({ type: "stop" })
			}
		})

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("stop")
		expect(result.removeFrame).toBe(true)
	})

	it("stops a run waiting on a call when the page answers it with a stop", () => {
		const h = new Harness()
		const procedures = h.load("excel", main('x = Range("A1").Value'))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const call = h.take()

		expect(call?.type).toBe("call")
		h.send({ type: "stop" })

		const reply: MacroReply = { outcome: "terminated", reason: "stop", message: "This macro was stopped" }

		h.send({ type: "reply", seq: call?.type === "call" ? call.seq : -1, bytes: 10_000, reply })

		const { result } = h.finish(undefined)

		expect(result.termination).toBe("stop")
	})

	it("ends a run at its instruction budget and keeps the project", () => {
		const h = new Harness({ instructions: 50_000, sliceInstructions: 1000 })
		const procedures = h.load(
			"excel",
			`Dim n As Long\n${main("n = n + 1\nOn Error Resume Next\nDo\nLoop")}\nSub Show()\nDebug.Print n\nEnd Sub`
		)

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(undefined)

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("instructions")
		expect(result.removeFrame).toBe(false)

		h.start(procedureOf(procedures, "Show"), SHEET_INIT)
		expect(h.lines(h.finish(undefined).result)).toEqual([" 1 "])
	})

	it("ends a run that runs out of its heap ledger", () => {
		const h = new Harness({ ledgerBytes: 1 << 20 })
		const procedures = h.load("excel", main('s = "x"\nOn Error Resume Next\nDo\ns = s & s\nLoop'))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(undefined)

		expect(result.termination).toBe("memory")
		expect(result.removeFrame).toBe(true)
	})

	it("posts a heartbeat of the run at the heartbeat interval while it has the ball", () => {
		const h = new Harness({ instructions: 200_000, sliceInstructions: 1000 })
		const procedures = h.load("excel", LOOP)

		h.tick = MACRO_RUN_LIMITS.heartbeatIntervalMs / 2

		const run = h.start(procedureOf(procedures, "Main"), SHEET_INIT)
		const beats: MacroSandboxMessage[] = []
		const { result, heartbeats } = h.finish(undefined, () => {
			beats.push(...h.posted.filter(m => m.type === "heartbeat" && !beats.includes(m)))
		})

		expect(result.termination).toBe("instructions")
		expect(heartbeats).toBeGreaterThan(10)
		expect(beats.every(m => m.type === "heartbeat" && m.run === run)).toBe(true)
	})

	it("sends the latest StatusBar text between slices once per heartbeat interval, without the VM waiting on it", () => {
		const h = new Harness({ sliceInstructions: 1000 })
		const page = new FakeSheetHost()
		const procedures = h.load(
			"excel",
			main('For i = 1 To 20000: Cells(i, 1).Value = i: Application.StatusBar = "Row " & i: Next\nApplication.StatusBar = "Done"')
		)

		h.tick = MACRO_RUN_LIMITS.heartbeatIntervalMs / 4
		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result, calls } = h.finish(page)

		expect(result.outcome).toBe("done")
		expect(page.get(19_999, 0)?.number).toBe(20_000)
		// A few lines while the loop runs, then the last one with the run's end: never one per iteration.
		expect(page.statuses.length).toBeGreaterThan(2)
		expect(page.statuses.length).toBeLessThan(200)
		expect(page.statuses.at(-1)).toBe("Done")
		expect(page.statuses.slice(0, -1).every(text => text.startsWith("Row "))).toBe(true)
		expect(calls).toBeLessThan(page.statuses.length + 5)
	})

	it.each([
		{ name: "reads and writes cells", body: "Cells(i, 2).Value = Cells(i, 1).Value * 2" },
		{ name: "writes formulas", body: 'Cells(i, 2).Formula = "=A" & i' }
	])("sends the latest StatusBar text a few times a second in a loop that $name", ({ body }) => {
		const h = new Harness()
		const page = new FakeSheetHost()
		const procedures = h.load(
			"excel",
			main(`For i = 1 To 500: ${body}: Application.StatusBar = "Row " & i: Next\nApplication.StatusBar = "Done"`)
		)

		h.tick = MACRO_RUN_LIMITS.heartbeatIntervalMs / 40
		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result, calls } = h.finish(page)

		expect(result.outcome).toBe("done")
		expect(page.statuses.length).toBeGreaterThan(5)
		expect(page.statuses.length).toBeLessThan(calls / 5)
		expect(page.statuses.at(-1)).toBe("Done")
		expect(page.statuses.slice(0, -1).every(text => text.startsWith("Row "))).toBe(true)
	})

	it("stops a run whose status line the page answers with the run's end", () => {
		const h = new Harness({ sliceInstructions: 1000 })
		const procedures = h.load("excel", main('On Error Resume Next\nDo: Application.StatusBar = "x": Loop'))
		const page: Page = {
			answer: message => {
				const reply: MacroReply = { outcome: "terminated", reason: "hostTime", message: "slow" }

				expect(message.type === "call" && message.call.op).toBe("status")

				return { seq: message.type === "call" ? message.seq : -1, bytes: 10_000, reply }
			}
		}

		h.tick = MACRO_RUN_LIMITS.heartbeatIntervalMs
		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(page)

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("hostTime")
	})

	it("posts no heartbeat while the clock has not reached the interval", () => {
		const h = new Harness({ instructions: 100_000, sliceInstructions: 1000 })
		const procedures = h.load("excel", LOOP)

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)
		expect(h.finish(undefined).heartbeats).toBe(0)
	})
})

describe("macro sandbox driver: protocol", () => {
	it("ends a run untrappably when a reply comes with no call outstanding", () => {
		const h = new Harness({ sliceInstructions: 1000 })
		const procedures = h.load("excel", main("On Error Resume Next\nDo\nLoop"))
		let sent = false

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)

		const { result } = h.finish(undefined, () => {
			if (!sent) {
				sent = true
				h.send({ type: "reply", seq: 0, bytes: 100, reply: { outcome: "ok", result: {} } })
			}
		})

		expect(result.termination).toBe("protocol")
		expect(result.removeFrame).toBe(true)
	})

	it("ends a run whose reply does not answer the outstanding call", () => {
		const h = new Harness()
		const procedures = h.load("excel", main('On Error Resume Next\nx = Range("A1").Value'))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)
		expect(h.take()?.type).toBe("call")
		h.send({ type: "reply", seq: 999, bytes: 100, reply: { outcome: "ok", result: {} } })
		expect(h.finish(undefined).result.termination).toBe("protocol")
	})

	it("refuses a run on a document its project was not loaded for, or of a procedure it did not list", () => {
		const h = new Harness()
		const procedures = h.load("excel", `${main("")}\nPrivate Sub Hidden()\nEnd Sub`)

		h.start(procedureOf(procedures, "Main"), { host: "deck" })
		expect(h.finish(undefined).result.termination).toBe("protocol")

		h.start(1, SHEET_INIT)
		expect(h.finish(undefined).result.termination).toBe("protocol")

		h.start(procedureOf(procedures, "Main"), { host: "sheet", sheet: { active: -1 } } as unknown as MacroRunInit)
		expect(h.finish(undefined).result.termination).toBe("protocol")
	})

	it("ignores a run id that does not move forward", () => {
		const h = new Harness()
		const procedures = h.load("excel", main(""))

		h.start(procedureOf(procedures, "Main"), SHEET_INIT)
		expect(h.finish(undefined).result.outcome).toBe("done")
		h.send({ type: "run", run: 1, procedure: procedureOf(procedures, "Main"), init: SHEET_INIT })
		expect(h.drain()).toEqual([])
	})
})
