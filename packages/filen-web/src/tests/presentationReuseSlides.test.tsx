// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import { slideRef, type SlideRef } from "@filen/office/core/presentation"
import "@/lib/i18n"

// Reuse Slides' list: its tiles are watched against the list itself (it scrolls inside the dialog, which would clip a
// margin around the page), and a thumbnail is asked for only as its tile comes near.

const thumbnails = vi.fn((_refs: readonly SlideRef[]) => Promise.resolve())
const SLIDES = Array.from({ length: 100 }, (_, index) => slideRef(256 + index))

vi.mock("@/features/presentation/lib/presentationEngine", () => ({ presentationPool: {} }))
vi.mock("@/features/presentation/lib/foreignSlides", () => ({
	openSlideSource: () =>
		Promise.resolve({ ok: true, deck: { client: { thumbnails }, slides: SLIDES, size: { cx: 16, cy: 9 }, close: () => undefined } }),
	sourceSlides: vi.fn()
}))

const { ReuseSlidesDialog } = await import("@/features/presentation/components/reuseSlides")

class FakeObserver {
	readonly watched = new Set<Element>()
	disconnected = false
	readonly tell: (entries: Partial<IntersectionObserverEntry>[]) => void
	readonly options: IntersectionObserverInit

	constructor(tell: (entries: Partial<IntersectionObserverEntry>[]) => void, options: IntersectionObserverInit = {}) {
		this.tell = tell
		this.options = options
		observers.push(this)
	}

	observe(element: Element): void {
		this.watched.add(element)
	}

	unobserve(element: Element): void {
		this.watched.delete(element)
	}

	disconnect(): void {
		this.disconnected = true
	}
}

let observers: FakeObserver[]

beforeEach(() => {
	observers = []
	thumbnails.mockClear()
	vi.stubGlobal("IntersectionObserver", FakeObserver)
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

async function open() {
	const view = render(
		<ReuseSlidesDialog
			source={{ kind: "file", file: new File(["x"], "deck.pptx") }}
			onClose={() => undefined}
		/>
	)

	return { view, list: await screen.findByRole("list") }
}

describe("the slides to reuse", () => {
	it("watches the tiles against the scrolling list, and asks only for those that come near", async () => {
		const { view, list } = await open()
		const observer = observers.find(each => each.watched.size > 0)

		expect(observer?.options.root).toBe(list)
		expect(observer?.options.rootMargin).toBe("200px")
		expect(observer?.watched.size).toBe(100)
		await act(async () => {
			await Promise.resolve()
		})
		expect(thumbnails).not.toHaveBeenCalled()

		const [first] = observer?.watched ?? []

		if (first === undefined) throw new Error("no tile is watched")

		await act(async () => {
			observer?.tell([{ target: first, isIntersecting: true, intersectionRatio: 0 }])
			await Promise.resolve()
		})
		expect(thumbnails.mock.calls).toEqual([[[SLIDES[0]], 160]])

		view.unmount()
		expect(observer?.disconnected).toBe(true)
	})

	it("asks for every slide where nothing can watch them", async () => {
		vi.stubGlobal("IntersectionObserver", undefined)
		await open()
		await act(async () => {
			await Promise.resolve()
		})
		expect(thumbnails.mock.calls[0]?.[0]).toHaveLength(100)
	})
})
