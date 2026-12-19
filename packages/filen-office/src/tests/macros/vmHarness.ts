import type { MacroProgram } from "../../core/macros/lang/bytecode"
import { compileProject } from "../../core/macros/lang/compile"
import { type MacroNative, type MacroRunResult, type MacroStep, MacroVm, type MacroVmOptions } from "../../core/macros/lang/vm"
import type { MacroModuleKind } from "../../core/macros/types"

// Test helpers for the VM: compile modules and run a procedure to its end.

export interface VmModule {
	readonly name: string
	readonly source: string
	readonly kind?: MacroModuleKind
	readonly attributes?: readonly { readonly name: string; readonly value: string; readonly member: string | undefined }[]
}

export function compileModules(modules: readonly VmModule[] | string, natives?: ReadonlyMap<string, MacroNative>): MacroProgram {
	const specs: readonly VmModule[] = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules
	const globals = new Set(["err", "doevents", "evaluate", ...(natives?.keys() ?? [])])

	return compileProject(
		specs.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: m.attributes ?? [] })),
		{ language: "vba", globals }
	)
}

export function makeVm(modules: readonly VmModule[] | string, options: MacroVmOptions = {}): MacroVm {
	const program = compileModules(modules, options.natives)

	for (const module of program.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message} at ${module.error.line}:${module.error.col}`)
		}
	}

	return new MacroVm(program, options)
}

export function procedureIndex(vm: MacroVm, name: string): number {
	const index = vm.program.procedures.findIndex(p => p.name.toLowerCase() === name.toLowerCase())

	if (index < 0) {
		throw new Error(`no procedure ${name}`)
	}

	return index
}

// Runs to the end, answering no host calls (a host call fails the test).
export function finish(vm: MacroVm, first: MacroStep): MacroRunResult {
	let step = first

	for (let guard = 0; guard < 1_000_000; guard++) {
		if (step.kind === "done") {
			return step.result
		}

		if (step.kind === "host") {
			throw new Error("unexpected host call")
		}

		step = vm.step()
	}

	throw new Error("the run did not end")
}

export function runProc(vm: MacroVm, name = "Main"): MacroRunResult {
	return finish(vm, vm.start(procedureIndex(vm, name)))
}

// Compiles source and runs Main, returning its Debug.Print output (the run must end normally).
export function output(modules: readonly VmModule[] | string, options: MacroVmOptions = {}, name = "Main"): string {
	const result = runProc(makeVm(modules, options), name)

	if (result.outcome !== "done") {
		throw new Error(
			`run ended with ${result.outcome}: ${result.error?.number} ${result.error?.description} ${result.terminationMessage ?? ""}`
		)
	}

	return result.output
}
