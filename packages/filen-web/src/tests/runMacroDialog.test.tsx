// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { MacroProcedureInfo } from "@filen/office/core/macros/bridge/protocol"
import type { MacroModule } from "@filen/office/core/macros/types"
import { RunMacroDialog } from "@/features/office/macros/runMacroDialog"
import "@/lib/i18n"
import { common } from "@/locales/en/common"
import { preview } from "@/locales/en/preview"

// The Run Macro list while its procedures load, what its filter does to the selection, and how it names procedures whose
// names repeat.

const MODULES = [{ name: "Module1", kind: "standard" }] as unknown as readonly MacroModule[]
const PROCEDURES: readonly MacroProcedureInfo[] = [
	{ index: 0, module: "Module1", name: "DeleteAll", notRunnable: undefined },
	{ index: 1, module: "Module1", name: "Report", notRunnable: undefined }
]

function show(procedures: readonly MacroProcedureInfo[] | undefined, modules = MODULES) {
	const onRun = vi.fn()

	render(
		<RunMacroDialog
			open
			onOpenChange={() => undefined}
			procedures={procedures}
			modules={modules}
			onRun={onRun}
		/>
	)

	return onRun
}

function filter(text: string): void {
	fireEvent.change(screen.getByRole("textbox"), { target: { value: text } })
}

function run(): HTMLButtonElement {
	return screen.getByRole("button", { name: "Run" })
}

function listed(): (string | null)[] {
	return screen.getAllByRole("option").map(option => option.textContent)
}

afterEach(cleanup)

describe("the Run Macro list", () => {
	it("says it is loading, not empty, until the procedures are known", () => {
		show(undefined)
		expect(screen.queryByText(preview.previewOfficeMacroRunListEmpty)).toBeNull()

		const loading = screen.getByText(common.loading)

		expect(screen.getByRole("listbox").contains(loading)).toBe(false)
		expect(run().disabled).toBe(true)
	})

	it("says a loaded list without macros is empty", () => {
		show([])
		expect(screen.getByText(preview.previewOfficeMacroRunListEmpty)).toBeTruthy()
		expect(screen.queryByText(common.loading)).toBeNull()
	})

	it("never runs a macro the filter hides, and gives the selection back with it", () => {
		const onRun = show(PROCEDURES)

		fireEvent.click(screen.getByRole("option", { name: "DeleteAll" }))
		expect(run().disabled).toBe(false)
		filter("Rep")
		expect(run().disabled).toBe(true)
		fireEvent.click(run())
		expect(onRun).not.toHaveBeenCalled()

		filter("")
		fireEvent.click(run())
		expect(onRun).toHaveBeenCalledWith(PROCEDURES[0])
	})
})

describe("the names in the Run Macro list", () => {
	const module = (name: string, kind: MacroModule["kind"], library?: string) => ({ name, kind, library }) as unknown as MacroModule
	const procedure = (index: number, module: string, name: string, library?: string): MacroProcedureInfo => ({
		index,
		module,
		name,
		notRunnable: undefined,
		...(library === undefined ? {} : { library })
	})

	it("adds the module where standard modules repeat a name, and finds them by it", () => {
		const procedures = [
			procedure(0, "Import", "Main"),
			procedure(1, "Cleanup", "MAIN"),
			procedure(2, "Import", "Report"),
			procedure(3, "Sheet1", "Report"),
			procedure(4, "Import", "Only")
		]
		const onRun = show(procedures, [module("Import", "standard"), module("Cleanup", "standard"), module("Sheet1", "document")])

		expect(listed()).toEqual(["Import.Main", "Cleanup.MAIN", "Import.Report", "Sheet1.Report", "Only"])
		filter("clean")
		// Counted over the whole list: a name does not change as the filter narrows it.
		expect(listed()).toEqual(["Cleanup.MAIN"])
		fireEvent.click(screen.getByRole("option"))
		fireEvent.click(run())
		expect(onRun).toHaveBeenCalledWith(procedures[1])
	})

	it("adds the library only where a module and its macro repeat in another library", () => {
		show(
			[
				procedure(0, "Module1", "Main", "Standard"),
				procedure(1, "Module1", "Main", "Tools"),
				procedure(2, "Module2", "Main", "Tools"),
				procedure(3, "Module1", "Only", "Tools")
			],
			[module("Module1", "standard", "Standard"), module("Module1", "standard", "Tools"), module("Module2", "standard", "Tools")]
		)
		expect(listed()).toEqual(["Standard.Module1.Main", "Tools.Module1.Main", "Module2.Main", "Only"])
	})

	it("keeps an event procedure's module in its confirm, and names the library where two would read the same", () => {
		const modules = [module("Module1", "standard", "Standard"), module("Module1", "standard", "Tools")]
		const ask = (option: string): string | null => {
			fireEvent.click(screen.getByRole("option", { name: option }))
			fireEvent.click(run())

			return screen.getByRole("heading").textContent
		}

		show([procedure(0, "Module1", "Auto_Open", "Standard")], modules)
		expect(ask("Auto_Open")).toBe("Run Module1.Auto_Open?")
		cleanup()

		show([procedure(0, "Module1", "Auto_Open", "Standard"), procedure(1, "Module1", "Auto_Open", "Tools")], modules)
		expect(ask("Tools.Module1.Auto_Open")).toBe("Run Tools.Module1.Auto_Open?")
	})
})
