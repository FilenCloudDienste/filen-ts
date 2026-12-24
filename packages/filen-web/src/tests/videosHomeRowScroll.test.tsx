// @vitest-environment jsdom

import { createElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, within, type RenderResult } from "@testing-library/react"
import "@/lib/i18n"
import type { HomeResult } from "@/workers/videoIndex/catalog.logic"
import type { VideoLibraryRootView } from "@/features/videos/lib/libraryView.logic"

// A home row's sideways scrolling: each arrow shows only where the row can still go, and the position outlasts the
// row's cards being dropped while it is far from the screen.

const { home, observers, sizes } = vi.hoisted(() => ({
	home: { current: null as HomeResult | null },
	observers: [] as {
		callback: IntersectionObserverCallback
		options: IntersectionObserverInit | undefined
		targets: Set<Element>
	}[],
	sizes: { width: 0, observers: new Set<{ deliver: () => void }>() }
}))

vi.mock("@tanstack/react-router", () => ({
	useRouterState: () => "entry",
	Link: ({ children }: { children: ReactNode }) => createElement("a", { href: "#" }, children)
}))
vi.mock("@/features/videos/queries/catalog", () => ({ useCatalogHomeQuery: () => ({ data: home.current }) }))
vi.mock("@/features/videos/hooks/useWatchStateLoaded", () => ({ useWatchStateLoaded: () => true }))
vi.mock("@/features/videos/hooks/useVideoCardActions", () => ({ useVideoCardActions: () => vi.fn() }))
vi.mock("@/features/videos/hooks/useVideoLibraryView", () => ({ useVideoRootNames: () => new Map() }))
vi.mock("@/features/videos/components/homeHero", () => ({ HomeHero: () => null }))
vi.mock("@/features/videos/components/videoCard", () => ({
	VideoCard: ({ width }: { width: number }) => createElement("div", { role: "listitem", style: { width } })
}))

import { VideosHomeRows } from "@/features/videos/components/homeRows"
import { CARD_GAP } from "@/features/videos/lib/homeRows.logic"
import { homeCatalog, movieItem, title } from "@/tests/support/videoHome"

class FakeIntersectionObserver {
	private readonly entry: (typeof observers)[number]

	public constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
		this.entry = { callback, options, targets: new Set() }
		observers.push(this.entry)
	}

	public observe(target: Element): void {
		this.entry.targets.add(target)
	}

	public unobserve(target: Element): void {
		this.entry.targets.delete(target)
	}

	public disconnect(): void {
		this.entry.targets.clear()
	}
}

// Reports a target when it is first observed and on a resize, never when its content grows, as the real one.
class FakeResizeObserver implements ResizeObserver {
	private readonly targets = new Set<Element>()
	private readonly callback: ResizeObserverCallback

	public constructor(callback: ResizeObserverCallback) {
		this.callback = callback
		sizes.observers.add(this)
	}

	public deliver(): void {
		for (const target of this.targets) {
			this.report(target)
		}
	}

	public observe(target: Element): void {
		this.targets.add(target)
		this.report(target)
	}

	public unobserve(target: Element): void {
		this.targets.delete(target)
	}

	public disconnect(): void {
		this.targets.clear()
		sizes.observers.delete(this)
	}

	private report(target: Element): void {
		this.callback([{ target, contentRect: { width: sizes.width, height: 800 } } as unknown as ResizeObserverEntry], this)
	}
}

const ROOTS: VideoLibraryRootView[] = [{ uuid: "root", type: "auto", enabled: true, status: undefined, phase: "ready" }]
const BACK = "Scroll back"
const FORWARD = "Scroll forward"

// The scroller's content as laid out: its cards, the gaps between them and the padding at both ends.
function contentWidth(element: Element): number {
	const cards = [...element.children].filter(child => child instanceof HTMLElement)

	return cards.reduce((sum, card) => sum + Number.parseFloat(card.style.width), 0) + CARD_GAP * Math.max(0, cards.length - 1) + 32
}

function setHome(count: number): void {
	const titles = Array.from({ length: count }, (_, i) => title(`m${String(i).padStart(2, "0")}`, { dateAdded: i }))

	home.current = homeCatalog({ titles, items: titles.map(item => movieItem(item.id, { dateAdded: item.dateAdded })) }).home({
		roots: ["root"],
		now: 0,
		heroPreviousId: null,
		heroSeed: 0
	})
}

const page = document.createElement("div")
const element = () => createElement(VideosHomeRows, { roots: ROOTS, scrollElement: page })

function rowAt(view: RenderResult, index: number) {
	const section = view.container.querySelectorAll("section")[index]
	const scroller = section?.querySelector<HTMLElement>("[role=list]")

	if (section === undefined || scroller === null || scroller === undefined) {
		throw new Error("row not rendered")
	}

	return {
		scroller,
		cards: () => scroller.querySelectorAll("[role=listitem]").length,
		arrows: () => [...section.querySelectorAll("button")].map(button => button.getAttribute("aria-label")),
		arrow: (label: string) => within(section).getByLabelText(label, { selector: "button" }),
		scroll: (left: number) => {
			scroller.scrollLeft = left
			fireEvent.scroll(scroller)
		},
		near: (value: boolean) => {
			act(() => {
				for (const observer of observers.filter(entry => entry.options?.rootMargin === "100% 0px" && entry.targets.has(section))) {
					observer.callback(
						[
							{
								target: section,
								isIntersecting: value,
								intersectionRatio: value ? 1 : 0
							} as unknown as IntersectionObserverEntry
						],
						observer as unknown as IntersectionObserver
					)
				}
			})
		}
	}
}

beforeEach(() => {
	vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
	vi.stubGlobal("ResizeObserver", FakeResizeObserver)
	sizes.width = 1200
	observers.length = 0
	vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => sizes.width)
	vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
		return Math.max(sizes.width, Math.round(contentWidth(this)))
	})
	Element.prototype.scrollTo = vi.fn(function (this: Element, options: ScrollToOptions) {
		this.scrollLeft = options.left ?? this.scrollLeft
	}) as unknown as typeof Element.prototype.scrollTo
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	sizes.observers.clear()
})

describe("a home row's arrows", () => {
	it("shows neither when every card fits", () => {
		setHome(6)

		const view = render(element())
		const row = rowAt(view, 0)

		expect(row.cards()).toBe(6)
		expect(row.arrows()).toEqual([])
		view.unmount()
	})

	it("shows each only while the row can scroll that way", () => {
		setHome(30)

		const view = render(element())
		const row = rowAt(view, 0)

		// Only the cards in view and the next are mounted.
		expect(row.cards()).toBe(8)
		expect(row.arrows()).toEqual([FORWARD])

		// To the end of those: the rest mount, so there is further to go.
		row.scroll(row.scroller.scrollWidth - 1200)

		expect(row.cards()).toBe(30)
		expect(row.arrows()).toEqual([BACK, FORWARD])

		row.scroll(row.scroller.scrollWidth - 1200)

		expect(row.arrows()).toEqual([BACK])

		row.scroll(0)

		expect(row.arrows()).toEqual([FORWARD])
		view.unmount()
	})

	it("keeps the one under the pointer until the pointer leaves it", () => {
		setHome(30)

		const view = render(element())
		const row = rowAt(view, 0)

		row.scroll(1200)
		fireEvent.pointerEnter(row.arrow(FORWARD))
		row.scroll(row.scroller.scrollWidth - 1200)

		// The next click of a series reaches the arrow, not the card below it.
		expect(row.arrows()).toEqual([BACK, FORWARD])
		expect(row.arrow(FORWARD).getAttribute("aria-disabled")).toBe("true")

		fireEvent.pointerLeave(row.arrow(FORWARD))

		expect(row.arrows()).toEqual([BACK])

		fireEvent.pointerEnter(row.arrow(BACK))
		row.scroll(0)

		expect(row.arrows()).toEqual([BACK, FORWARD])
		expect(row.arrow(BACK).getAttribute("aria-disabled")).toBe("true")
		expect(row.arrow(FORWARD).hasAttribute("aria-disabled")).toBe(false)

		fireEvent.pointerLeave(row.arrow(BACK))

		expect(row.arrows()).toEqual([FORWARD])
		view.unmount()
	})

	it("follows the row's cards and the window's size", () => {
		setHome(6)

		const view = render(element())
		const row = rowAt(view, 0)

		setHome(7)
		view.rerender(element())

		expect(row.arrows()).toEqual([FORWARD])

		setHome(5)
		view.rerender(element())

		expect(row.arrows()).toEqual([])

		// 4.3 posters in view.
		sizes.width = 800
		act(() => {
			for (const observer of [...sizes.observers]) {
				observer.deliver()
			}
		})

		expect(row.arrows()).toEqual([FORWARD])
		view.unmount()
	})
})

describe("a home row far from the screen", () => {
	it("scrolls where it was once its cards are back", () => {
		setHome(30)

		const view = render(element())
		const row = rowAt(view, 1)

		row.near(true)
		row.scroll(900)

		expect(row.cards()).toBe(30)

		row.near(false)

		expect(row.cards()).toBe(0)

		// Nothing left to scroll: the browser moves the emptied row to its start and reports it.
		row.scroll(0)
		row.near(true)

		expect(row.cards()).toBe(30)
		expect(row.scroller.scrollLeft).toBe(900)

		// Scrolled to its start by the user, it stays there.
		row.scroll(0)
		row.near(false)
		row.near(true)

		expect(row.scroller.scrollLeft).toBe(0)
		view.unmount()
	})
})
