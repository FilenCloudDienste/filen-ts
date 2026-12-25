// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest"
import { cleanup, renderHook } from "@testing-library/react"
import { slideRef, type Action } from "@filen/office/core/presentation"
import { IDLE_PRESENTATION, type PresentationDocument, type PresentationStore } from "@filen/office/react/presentation"
import "@/lib/i18n"

// Where a followed jump takes the page's slide, outside the show.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/lib/trustedLinks/trustedDomainsQuery", () => ({
	useTrustedDomainsQuery: () => ({ data: new Set<string>(), refetch: () => Promise.resolve() })
}))
vi.mock("@/features/presentation/components/slideshow/deckSlideShow", () => ({ DeckSlideShow: () => null }))
vi.mock("@/features/presentation/components/slideshow/setUpHost", () => ({ SetUpShowHost: () => null }))

const { useDeckPresentation } = await import("@/features/presentation/hooks/useDeckPresentation")

const deck: PresentationDocument = {
	...IDLE_PRESENTATION,
	status: "ready",
	slides: [1, 2, 3, 4].map(ref => ({ ref: slideRef(ref), hidden: false }))
}

afterEach(cleanup)

it("goes to the slide a jump names, or to the next one when the deck no longer has it", () => {
	const go = vi.fn()
	const { result } = renderHook(() =>
		useDeckPresentation({ store: {} as PresentationStore, deck, index: 1, go, focusSlide: { current: null } })
	)
	const follow = (action: Action): void => {
		result.current.actions.action(action, { via: "click", mode: "view", modifier: false, shape: { slide: slideRef(2), id: 2 } })
	}

	follow({ kind: "slide", slide: slideRef(4) })
	expect(go).toHaveBeenLastCalledWith(3)
	follow({ kind: "slide", slide: slideRef(99) })
	expect(go).toHaveBeenLastCalledWith(2)
})
