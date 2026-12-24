// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import "@/lib/i18n"
import { IconsDialog } from "@/features/spreadsheet/objects/iconsDialog"

afterEach(() => {
	cleanup()
})

it("lists each icon as a button inside its list item, and picks it by name", () => {
	const onPick = vi.fn()

	render(
		<IconsDialog
			onClose={() => undefined}
			onPick={onPick}
		/>
	)
	fireEvent.change(screen.getByRole("searchbox"), { target: { value: "arrow big down dash" } })

	const [item] = within(screen.getByRole("list")).getAllByRole("listitem")

	if (item === undefined) throw new Error("no icon listed")

	fireEvent.click(within(item).getByRole("button", { name: "Arrow big down dash" }))
	expect(onPick).toHaveBeenCalledWith(expect.stringContaining("<svg"), "Arrow big down dash")
})
