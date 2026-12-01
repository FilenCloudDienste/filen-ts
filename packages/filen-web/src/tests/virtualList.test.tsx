// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { act, cleanup, render, renderHook } from "@testing-library/react"
import { Virtualizer, observeElementOffset, observeElementRect, elementScroll, type VirtualizerOptions } from "@tanstack/virtual-core"
import { observeElementOffsetFromAttach, useVirtualList, type VirtualList } from "@/lib/virtualList"
import { stubElementSize } from "@/tests/stubElementSize"
import { VirtualListConsumer, type Row } from "@/tests/compiled/virtualListConsumer"

function scrollable(scrollTop: number): HTMLDivElement {
	const element = document.createElement("div")

	element.scrollTop = scrollTop
	document.body.append(element)

	return element
}

// A real virtualizer whose scroll element can be swapped, the way a listing's container remounts across a
// loading state.
function harness(observe: VirtualizerOptions<HTMLDivElement, HTMLDivElement>["observeElementOffset"]) {
	let current: HTMLDivElement | null = null
	const virtualizer = new Virtualizer<HTMLDivElement, HTMLDivElement>({
		count: 100,
		getScrollElement: () => current,
		estimateSize: () => 40,
		scrollToFn: elementScroll,
		observeElementRect,
		observeElementOffset: observe
	})

	return {
		virtualizer,
		attach: (element: HTMLDivElement | null) => {
			current = element
			virtualizer._willUpdate()
		}
	}
}

describe("observeElementOffsetFromAttach", () => {
	it("takes a replacement element's own offset instead of the old element's", () => {
		const { virtualizer, attach } = harness(observeElementOffsetFromAttach)
		const first = scrollable(0)

		attach(first)
		first.scrollTop = 1200
		first.dispatchEvent(new Event("scroll"))
		expect(virtualizer.scrollOffset).toBe(1200)

		attach(null)
		attach(scrollable(0))

		expect(virtualizer.scrollOffset).toBe(0)
	})

	// When this fails after a virtual-core bump, the library resets the offset itself and the helper can go.
	it("is what the default observer gets wrong: it keeps the old element's offset", () => {
		const { virtualizer, attach } = harness(observeElementOffset)
		const first = scrollable(0)

		attach(first)
		first.scrollTop = 1200
		first.dispatchEvent(new Event("scroll"))

		attach(null)
		attach(scrollable(0))

		expect(virtualizer.scrollOffset).toBe(1200)
	})

	it("still follows scroll events after attaching", () => {
		const { virtualizer, attach } = harness(observeElementOffsetFromAttach)
		const element = scrollable(300)

		attach(element)
		expect(virtualizer.scrollOffset).toBe(300)

		element.scrollTop = 500
		element.dispatchEvent(new Event("scroll"))
		expect(virtualizer.scrollOffset).toBe(500)
	})
})

// The hook drives the engine through members virtual-core does not document (_didMount, _willUpdate, setOptions
// during render, measurementsCache): a bump that renames one fails here first.
it("relies on virtual-core members that exist on the pinned version", () => {
	const { virtualizer } = harness(observeElementOffsetFromAttach)

	expect(typeof virtualizer._didMount).toBe("function")
	expect(typeof virtualizer._willUpdate).toBe("function")
	expect(typeof virtualizer.setOptions).toBe("function")
	expect(Array.isArray(virtualizer.measurementsCache)).toBe(true)
})

function makeRows(count: number, prefix = "row"): Row[] {
	return Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${String(index)}`, label: `${prefix} ${String(index)}` }))
}

function drawnLabels(container: HTMLElement): string[] {
	return Array.from(container.querySelectorAll("[data-row]"), row => row.getAttribute("data-row") ?? "")
}

function scroll(container: HTMLElement, top: number): void {
	const scroller = container.querySelector<HTMLElement>("[data-testid='scroller']")

	if (scroller === null) {
		throw new Error("no scroller")
	}

	scroller.scrollTop = top
	scroller.dispatchEvent(new Event("scroll"))
}

describe("useVirtualList in a compiled component", () => {
	let restoreSize: () => void = () => undefined

	beforeAll(() => {
		restoreSize = stubElementSize({ clientHeight: 90, clientWidth: 100 })
	})

	afterAll(() => {
		restoreSize()
	})

	afterEach(cleanup)

	function mount(rows: readonly Row[], scrollState = false) {
		const state = { renders: 0, lists: [] as VirtualList<HTMLDivElement>[] }
		const props = (next: readonly Row[]) => ({
			rows: next,
			scrollState,
			onRender: () => {
				state.renders += 1
			},
			onList: (list: VirtualList<HTMLDivElement>) => {
				state.lists.push(list)
			}
		})
		const view = render(createElement(VirtualListConsumer, props(rows)))

		return {
			...view,
			state,
			rerenderWith: (next: readonly Row[]) => {
				view.rerender(createElement(VirtualListConsumer, props(next)))
			}
		}
	}

	it("is compiled, so what follows tests a memoizing consumer", () => {
		expect(VirtualListConsumer.toString()).toMatch(/\$\[\d+\]/)
	})

	it("draws the rows in view and follows a scroll and a data change, with one handle throughout", () => {
		const { container, state, rerenderWith } = mount(makeRows(1000))

		expect(drawnLabels(container)).toEqual(["row 0", "row 1", "row 2", "row 3", "row 4"])

		act(() => {
			scroll(container, 2000)
		})
		expect(drawnLabels(container)[0]).toBe("row 100")

		rerenderWith(makeRows(1000, "renamed"))
		expect(drawnLabels(container)[0]).toBe("renamed 100")

		rerenderWith(makeRows(50, "short"))
		expect(container.querySelector("[data-testid='scroller'] > div")?.getAttribute("style")).toContain("height: 1000px")

		const handle = state.lists.at(-1)?.handle

		expect(state.lists.every(list => list.handle === handle)).toBe(true)
	})

	it("re-renders on a scroll only when the drawn rows change", () => {
		const { container, state } = mount(makeRows(1000))
		const before = state.renders

		// A 90px view over 20px rows: still rows 0-4, though the engine notifies (isScrolling turns on).
		act(() => {
			scroll(container, 5)
		})
		expect(state.renders).toBe(before)

		act(() => {
			scroll(container, 400)
		})
		expect(state.renders).toBe(before + 1)
		expect(drawnLabels(container)[0]).toBe("row 20")
	})

	it("with scrollState, also re-renders on the scrolling flag and returns the range and offset", () => {
		const { container, state } = mount(makeRows(1000), true)
		const before = state.renders

		act(() => {
			scroll(container, 5)
		})
		expect(state.renders).toBe(before + 1)

		const list = state.lists.at(-1) as unknown as { isScrolling: boolean; scrollOffset: number; range: { startIndex: number } | null }

		expect(list.isScrolling).toBe(true)
		expect(list.scrollOffset).toBe(5)
		expect(list.range?.startIndex).toBe(0)
	})

	it("draws the first rows in the commit's own task, before a paint, not after the store subscribes", async () => {
		const previous = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
		const host = document.createElement("div")

		document.body.append(host)
		;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false

		const root = createRoot(host)

		try {
			// A mutation observer's callback is a microtask of the task that committed: what it sees is what the first
			// paint shows. useSyncExternalStore subscribes in a later task.
			const firstPaint = new Promise<string[]>(resolve => {
				const observer = new MutationObserver(() => {
					observer.disconnect()
					resolve(drawnLabels(host))
				})

				observer.observe(host, { childList: true, subtree: true })
			})

			root.render(
				createElement(VirtualListConsumer, {
					rows: makeRows(1000),
					scrollState: false,
					onRender: () => undefined,
					onList: () => undefined
				})
			)

			expect(await firstPaint).toEqual(["row 0", "row 1", "row 2", "row 3", "row 4"])
		} finally {
			root.unmount()
			host.remove()
			;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT = previous
		}
	})
})

// Sizes that change on their own (the Word pane's page thumbnails after a relayout, the transfers list's second
// heading moving): the engine reads a new size function only once something else lays the rows out again.
describe("useVirtualList sizeKey", () => {
	function useSized(size: number, sizeKey?: number) {
		return useVirtualList({
			count: 10,
			getScrollElement: () => null,
			estimateSize: () => size,
			...(sizeKey === undefined ? {} : { sizeKey })
		})
	}

	it("is what lays the rows out again at their new size", () => {
		const { result, rerender } = renderHook(({ size }: { size: number }) => useSized(size, size), { initialProps: { size: 20 } })

		expect(result.current.totalSize).toBe(200)

		rerender({ size: 30 })

		expect(result.current.totalSize).toBe(300)
	})

	// When this fails after a virtual-core bump, the engine re-reads a new size function itself and sizeKey can go.
	it("is needed: a new size function alone leaves the rows at their old size", () => {
		const { result, rerender } = renderHook(({ size }: { size: number }) => useSized(size), { initialProps: { size: 20 } })

		rerender({ size: 30 })

		expect(result.current.totalSize).toBe(200)
	})

	it("keeps the first layout on mount", () => {
		const { result } = renderHook(() => useSized(20, 1))

		expect(result.current.totalSize).toBe(200)
	})
})
