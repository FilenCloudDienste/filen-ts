// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { MacroProcedureInfo } from "@filen/office/core/macros/bridge/protocol"
import type { MacroModule } from "@filen/office/core/macros/types"
import { RunMacroDialog } from "@/features/office/macros/runMacroDialog"
import "@/lib/i18n"
import { common } from "@/locales/en/common"
import { preview } from "@/locales/en/preview"

// The Run Macro list while its procedures load, and what its filter does to the selection.

const MODULES = [{ name: "Module1", kind: "standard" }] as unknown as readonly MacroModule[]
const PROCEDURES: readonly MacroProcedureInfo[] = [
	{ index: 0, module: "Module1", name: "DeleteAll", notRunnable: undefined },
	{ index: 1, module: "Module1", name: "Report", notRunnable: undefined }
]

function show(procedures: readonly MacroProcedureInfo[] | undefined) {
	const onRun = vi.fn()

	render(
		<RunMacroDialog
			open
			onOpenChange={() => undefined}
			procedures={procedures}
			modules={MODULES}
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
