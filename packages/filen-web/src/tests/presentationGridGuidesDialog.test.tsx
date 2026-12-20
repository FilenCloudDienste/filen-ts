// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import i18n from "i18next"
import type { SlideViewAids } from "@filen/office/core/presentation"
import { GridGuidesDialog, type GridGuidesChoice } from "@/features/presentation/components/gridGuidesDialog"
import { previewPptxRibbon } from "@/locales/en/previewPptx/ribbon"
import "@/lib/i18n"

// The Grid and Guides dialog: the shown gridlines and guides are the session's own, the grid is saved with the deck
// only when its spacing or snap changed, and a grid whose horizontal and vertical spacing differ is kept as it is
// while its spacing is untouched.

i18n.addResourceBundle("en", "preview", previewPptxRibbon, true, false)

// p:gridSpacing cx="76200" cy="152400", as LibreOffice Impress writes distinct X and Y resolutions.
const NON_SQUARE: SlideViewAids = { grid: { cx: 76_200, cy: 152_400, snap: true }, guides: [], showGuides: false }

function mount(aids: SlideViewAids): { readonly apply: ReturnType<typeof vi.fn<(choice: GridGuidesChoice) => void>> } {
	const apply = vi.fn<(choice: GridGuidesChoice) => void>()

	render(
		<GridGuidesDialog
			open
			saved
			aids={aids}
			gridlines={false}
			guides={false}
			unit="in"
			onApply={apply}
			onClose={() => undefined}
		/>
	)

	return { apply }
}

const ok = (): void => {
	fireEvent.click(screen.getByRole("button", { name: "OK" }))
}

afterEach(() => {
	cleanup()
})

describe("presentation Grid and Guides dialog", () => {
	it("leaves a non-square grid unsaved when only the gridlines are turned on", () => {
		const { apply } = mount(NON_SQUARE)

		fireEvent.click(screen.getByRole("switch", { name: "Display grid on screen" }))
		ok()

		expect(apply).toHaveBeenCalledWith({ gridlines: true, guides: false })
	})

	it("keeps both spacings of a non-square grid when only snap changes", () => {
		const { apply } = mount(NON_SQUARE)

		fireEvent.click(screen.getByRole("switch", { name: "Snap objects to grid" }))
		ok()

		expect(apply).toHaveBeenCalledWith({ grid: { cx: 76_200, cy: 152_400, snap: false }, gridlines: false, guides: false })
	})

	it("sets both spacings to a typed one", () => {
		const { apply } = mount(NON_SQUARE)

		fireEvent.change(screen.getByRole("textbox", { name: "Spacing (inches)" }), { target: { value: "0.25" } })
		ok()

		expect(apply).toHaveBeenCalledWith({ grid: { cx: 228_600, cy: 228_600, snap: true }, gridlines: false, guides: false })
	})
})
