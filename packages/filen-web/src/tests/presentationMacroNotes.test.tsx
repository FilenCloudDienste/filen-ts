// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest"
import { cleanup, render } from "@testing-library/react"
import type { PresentationDocument } from "@filen/office/react/presentation"
import "@/lib/i18n"
import { DeckNotes } from "@/features/presentation/components/deckChrome"
import { preview } from "@/locales/en/preview"

// The deck's strip says the deck carries macros from the deck's own fact, unless the macro banner says so already. It does not
// say whether they run: the banner that follows once they are read offers that.

afterEach(cleanup)

function deck(macros: boolean): PresentationDocument {
	return { info: { gate: [], ...(macros ? { macros: true } : {}) }, notices: [] } as unknown as PresentationDocument
}

describe("the deck's macro note", () => {
	it("is shown for a deck with macros and no banner", () => {
		const { container } = render(<DeckNotes deck={deck(true)} />)

		expect(container.textContent).toContain(preview.previewOfficeMacroNote)
	})

	it("is left to the banner, and absent for a deck without macros", () => {
		expect(
			render(
				<DeckNotes
					deck={deck(true)}
					macroBanner
				/>
			).container.textContent
		).toBe("")
		expect(render(<DeckNotes deck={deck(false)} />).container.textContent).toBe("")
	})
})
