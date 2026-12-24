// @vitest-environment jsdom

import { afterEach, expect, it } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { SheetFormControl } from "@filen/office/core/sheet"
import "@/lib/i18n"
import { FormControlDialog } from "@/features/spreadsheet/objects/formControlDialog"

afterEach(() => {
	cleanup()
})

it("names a check box's states by their label", () => {
	const control = { key: 0, stamp: "0", kind: "checkBox", text: "Done" } as unknown as SheetFormControl

	render(
		<FormControlDialog
			control={control}
			value={0}
			onClose={() => undefined}
			onApply={() => undefined}
		/>
	)

	expect(screen.getByRole("radiogroup", { name: "Value" })).toBeDefined()
})
