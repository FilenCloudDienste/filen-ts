// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import type { PresentationDocument, PresentationStore } from "@filen/office/react/presentation"
import "@/lib/i18n"
import { PresentationSlideSorter } from "@/features/presentation/components/slideSorter"
import { documentFocusTarget, macroRunFocusTarget } from "@/features/presentation/lib/documentFocus"

// What takes the deck's focus back (Find closing, Escape on the ribbon, a macro run's end) in each of its views.

const deck = {
	slides: [
		{ ref: 1, hidden: false },
		{ ref: 2, hidden: false }
	],
	thumbs: new Map()
} as unknown as PresentationDocument

const store = { requestThumbnails: () => undefined } as unknown as PresentationStore

function show({ sorter = false, text = false, stage = false }): { root: HTMLElement; slide: HTMLElement } {
	const { container } = render(
		<>
			{sorter && (
				<PresentationSlideSorter
					document={deck}
					store={store}
					current={0}
					thumbWidth={200}
					onSelect={() => undefined}
					onOpen={() => undefined}
				/>
			)}
			<div
				data-testid="slide"
				tabIndex={0}
			>
				{text && (
					<div data-fo-text-editor>
						<div
							contentEditable
							suppressContentEditableWarning
							data-testid="text"
						/>
					</div>
				)}
			</div>
			{stage && (
				<div
					data-fo-show-stage
					data-testid="stage"
					tabIndex={-1}
				/>
			)}
		</>
	)

	return { root: container, slide: screen.getByTestId("slide") }
}

describe("documentFocusTarget", () => {
	it("is the slide, or the text open in it", () => {
		const { root, slide } = show({ text: true })

		expect(documentFocusTarget(root, false, slide)).toBe(slide)
		expect(documentFocusTarget(root, true, slide)).toBe(screen.getByTestId("text"))
	})

	it("is the Slide Sorter's grid while it hides the slide", () => {
		const { root, slide } = show({ sorter: true })
		const target = documentFocusTarget(root, false, slide)

		expect(target).toBe(screen.getByRole("listbox", { name: "Slide Sorter" }))
		target?.focus()
		expect(document.activeElement).toBe(target)
	})

	// The speaker notes stay open under the sorter, hidden with the slide.
	it("is the Slide Sorter's grid while it hides an open text too", () => {
		const { root, slide } = show({ sorter: true, text: true })

		expect(documentFocusTarget(root, true, slide)).toBe(screen.getByRole("listbox", { name: "Slide Sorter" }))
	})

	it("is the running show's stage before anything under it", () => {
		const { root, slide } = show({ sorter: true, text: true, stage: true })

		expect(documentFocusTarget(root, true, slide)).toBe(screen.getByTestId("stage"))
	})
})

describe("macroRunFocusTarget", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	function mainPointer(kind: "fine" | "coarse"): void {
		vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(pointer: ${kind})` }))
	}

	it("leaves an open text alone under a finger, where it would open the on-screen keyboard", () => {
		const { root, slide } = show({ text: true })

		mainPointer("coarse")
		expect(macroRunFocusTarget(root, true, slide)).toBeNull()
		expect(macroRunFocusTarget(root, false, slide)).toBe(slide)

		mainPointer("fine")
		expect(macroRunFocusTarget(root, true, slide)).toBe(screen.getByTestId("text"))
	})

	it("is still the Slide Sorter's grid under a finger with a text open", () => {
		mainPointer("coarse")

		const { root, slide } = show({ sorter: true, text: true })

		expect(macroRunFocusTarget(root, true, slide)).toBe(screen.getByRole("listbox", { name: "Slide Sorter" }))
	})
})
