import { MacroBridgeClient, type MacroBridgeEnd, type MacroBridgeNext } from "../../../core/macros/bridge/client"
import type { MacroReply, MacroRunInit, MacroSandboxMessage } from "../../../core/macros/bridge/protocol"
import { createMacroObjectBuiltins } from "../../../core/macros/lang/builtins/objects"
import { MACRO_LIBRARY_CLASSES } from "../../../core/macros/lang/classes"
import { compileMacroDialectProject, type MacroDialectNatives, macroDialectSetup } from "../../../core/macros/lang/dialects"
import { type MacroRunResult, MacroVm } from "../../../core/macros/lang/vm"
import { createMacroExcelModel } from "../../../core/macros/model/excel"
import { createMacroUnoModel, type MacroUnoModel } from "../../../core/macros/model/uno"
import { allBuiltins } from "../builtinsHarness"
import { FakeDocxHost } from "../fixtures/fakeDocxHost"
import { FakeSheetHost } from "../fixtures/fakeSheetHost"

// Runs LibreOffice Basic projects with the UNO model (core/macros/model/uno.ts) against the fake spreadsheet and text
// pages of the Office models' tests, through the real bridge client, the way the sandbox's driver does.

export type UnoHostKind = "calc" | "writer"

// The documents uno.json's programs start from, in Filen and in the LibreOffice recording (record.ts builds the same):
// a spreadsheet with Sheet1 (A1 1, A2 "two", B1 2.5) and an empty Sheet2, and a text document of two paragraphs.
export function calcFixture(): FakeSheetHost {
	const page = new FakeSheetHost(["Sheet1", "Sheet2"])

	page.set(0, 0, 1)
	page.set(1, 0, "two")
	page.set(0, 1, 2.5)

	return page
}

export const WRITER_PARAGRAPHS: readonly string[] = ["Hello world", "Second paragraph"]

export function writerFixture(): FakeDocxHost {
	return new FakeDocxHost(WRITER_PARAGRAPHS)
}

// Anything that answers the bridge as the page does (a fake page, or a wrapper that misbehaves).
export interface UnoPage {
	answer(message: MacroSandboxMessage): { seq: number; bytes: number; reply: MacroReply }
}

export interface UnoModule {
	readonly name: string
	readonly source: string
}

export interface UnoRun {
	readonly result: MacroRunResult
	readonly end: MacroBridgeEnd
	// Debug.Print lines.
	readonly lines: string[]
}

export interface UnoHarness {
	readonly vm: MacroVm
	readonly client: MacroBridgeClient
	readonly model: MacroUnoModel
	run(name?: string): UnoRun
}

export interface UnoHarnessOptions {
	// Also give the Excel model as the project's Office model (modules with Option VBASupport 1).
	readonly office?: boolean
	// The run's host; by default the fake page's.
	readonly host?: MacroRunInit["host"]
}

export function unoHarness(modules: string | readonly UnoModule[], page: UnoPage, options: UnoHarnessOptions = {}): UnoHarness {
	const client = new MacroBridgeClient()
	const model = createMacroUnoModel(client)
	const office = options.office === true ? createMacroExcelModel(client) : undefined
	const natives: MacroDialectNatives = {
		common: new Map([...allBuiltins(), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES)]),
		uno: model.natives,
		...(office === undefined ? {} : { office: office.natives })
	}
	const setup = macroDialectSetup({ language: "basic", natives })
	const specs = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules
	const program = compileMacroDialectProject(
		specs.map(m => ({ name: m.name, kind: "standard", source: m.source, attributes: [] })),
		setup.compile
	)

	for (const module of program.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message} at ${module.error.line}:${module.error.col}`)
		}
	}

	const vm = new MacroVm(program, { natives: setup.natives, classes: MACRO_LIBRARY_CLASSES })
	const host = options.host ?? (page instanceof FakeSheetHost ? "sheet" : page instanceof FakeDocxHost ? "docx" : undefined)

	if (host === undefined) {
		throw new Error("a page that is no fake page needs its host")
	}

	const run = (name = "Main"): UnoRun => {
		const index = vm.program.procedures.findIndex(p => p.name.toLowerCase() === name.toLowerCase())

		if (index < 0) {
			throw new Error(`no procedure ${name}`)
		}

		client.beginRun(vm.ledger)
		office?.beginRun({ host, sheet: { active: 0, selection: [], activeCell: { row: 0, col: 0 } } })
		model.beginRun({ host })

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

	return { vm, client, model, run }
}

export const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`
