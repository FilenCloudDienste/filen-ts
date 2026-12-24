// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { MacroFinding } from "@filen/office/core/macros/lang/bytecode"
import { compileMacroDialectProject } from "@filen/office/core/macros/lang/dialects"
import type { MacroLanguage, MacroModule } from "@filen/office/core/macros/types"
import { macroModuleInputs } from "@/features/office/macros/findings"
import { MacroCodeViewer } from "@/features/office/macros/macroCodeViewer"
import { MacroConsentDialog } from "@/features/office/macros/macroConsentDialog"

vi.mock("@/workers/macroFindings.worker.ts?worker", () => ({ default: vi.fn() }))

// The badges View code puts on a module, from the findings as the worker compiles them: each module has those of its own
// code, whatever other modules name or are called; the consent dialog keeps one row per name.

const QUIET = "Sub Hello()\nEnd Sub"

function shell(lines: number): string {
	return `Sub Run()\n${"\n".repeat(lines)}    Shell "calc.exe"\nEnd Sub`
}

function module(name: string, source: string, library?: string): MacroModule {
	return { name, kind: "standard", library, source, attributes: [], hidden: false, readOnly: false, stomped: false }
}

function findingsOf(language: MacroLanguage, modules: readonly MacroModule[]): readonly MacroFinding[] {
	return compileMacroDialectProject(macroModuleInputs(modules), { language, globals: new Set() }).findings
}

function openViewer(language: MacroLanguage, modules: readonly MacroModule[]): void {
	render(
		<MacroCodeViewer
			open
			onOpenChange={() => undefined}
			fileName="book"
			inspection={{
				kind: "project",
				project: {
					readable: true,
					container: language === "vba" ? "ooxml" : "odf",
					language,
					name: "Project",
					codepage: undefined,
					modules,
					lockedForViewing: false,
					events: [],
					xlm: undefined,
					refusedLibraries: [],
					projectReferences: [],
					scripts: [],
					dialogs: []
				},
				projectDigest: "00",
				signature: { state: "unsigned", signatures: [] },
				stomped: false,
				xlm: { kind: "none" }
			}}
			findings={findingsOf(language, modules)}
		/>
	)
}

function details(): HTMLElement {
	return screen.getByRole("group")
}

// The blocked badges of each module, in list order.
function badges(): string[][] {
	return Array.from(screen.getByRole("dialog").querySelectorAll("[data-slot=macro-module]"), button => {
		fireEvent.click(button)

		return Array.from(details().querySelectorAll("[data-slot=badge]"), badge => badge.textContent).filter(text =>
			text.startsWith("Blocked")
		)
	})
}

describe("the blocked badges of View code", () => {
	it("are on every module that names the construct, with its own line", () => {
		openViewer("vba", [module("Module1", shell(0)), module("Module2", QUIET), module("Module3", shell(3))])

		expect(badges()).toEqual([[expect.stringContaining("Shell, line 2")], [], [expect.stringContaining("Shell, line 5")]])
	})

	it("are only on the module of the library that names it", () => {
		openViewer("basic", [module("Module1", QUIET, "Standard"), module("Module1", shell(1), "Tools")])

		expect(badges()).toEqual([[], [expect.stringContaining("Shell, line 3")]])
	})

	it("scroll by keyboard, named after the module", () => {
		openViewer("vba", [module("Module1", QUIET), module("Module2", QUIET)])
		badges()

		expect(details().tabIndex).toBe(0)
		expect(screen.getByRole("group", { name: "Module2" })).toBe(details())
	})
})

it("lists a name several modules use once in the consent dialog", () => {
	render(
		<MacroConsentDialog
			open
			onOpenChange={() => undefined}
			fileName="book.xlsm"
			canRemember={false}
			findings={findingsOf("vba", [module("Module1", shell(0)), module("Module2", shell(0))])}
			onEnable={() => undefined}
		/>
	)

	const list = screen.getByRole("dialog").querySelector("[data-slot=macro-consent-findings]")

	expect(list?.textContent).toContain("(2)")
	expect(list?.querySelectorAll("li li")).toHaveLength(1)
	expect(list?.querySelector("li li")?.textContent).toContain("Module1")
})
