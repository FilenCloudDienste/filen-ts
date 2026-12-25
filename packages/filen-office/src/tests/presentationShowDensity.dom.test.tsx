// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EMU_PER_PX } from "../core/drawingml/index"
import { slideRef } from "../core/presentation/model"
import { InkLayer } from "../react/presentation/ink/InkLayer"
import { createInkStore } from "../react/presentation/ink/store"
import type { ShowMirrorLink } from "../react/presentation/show/mirror"
import { ShowMirrorView } from "../react/presentation/show/mirrorView"

// The presenter's popup dragged to a screen of another density: its box keeps its CSS size, so only the popup's own
// resolution query tells.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

// A second document with a window of its own, whose resolution queries the test answers.
function popup(ratio: number, queries: boolean) {
	const doc = document.implementation.createHTMLDocument("")
	const listeners = new Map<string, Set<() => void>>()
	const listenersOf = (name: string): Set<() => void> => {
		const set = listeners.get(name) ?? new Set()

		listeners.set(name, set)

		return set
	}
	const view = {
		document: doc,
		devicePixelRatio: ratio,
		// React looks for the focused frame through it.
		HTMLIFrameElement: Reflect.get(globalThis, "HTMLIFrameElement"),
		addEventListener: (type: string, listener: () => void) => listenersOf(type).add(listener),
		removeEventListener: (type: string, listener: () => void) => listenersOf(type).delete(listener),
		...(queries
			? {
					matchMedia: (query: string) => ({
						addEventListener: (_type: string, listener: () => void) => listenersOf(query).add(listener),
						removeEventListener: (_type: string, listener: () => void) => listenersOf(query).delete(listener)
					})
				}
			: {})
	}

	Object.defineProperty(doc, "defaultView", { value: view, configurable: true })

	return {
		doc,
		listening: () => [...listeners].filter(([, set]) => set.size > 0).map(([name]) => name),
		// The window on a screen of `next` device px per CSS px, told by the event `name`.
		moveTo: (next: number, name: string) => {
			view.devicePixelRatio = next

			for (const listener of [...listenersOf(name)]) listener()
		}
	}
}

describe("the presenter's current slide on another screen", () => {
	const slide = slideRef(2)
	const size = { cx: 400 * EMU_PER_PX, cy: 300 * EMU_PER_PX }
	let root: Root

	beforeEach(() => {
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400)
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300)
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 300))
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
			setTransform: () => undefined,
			clearRect: () => undefined,
			beginPath: () => undefined,
			moveTo: () => undefined,
			lineTo: () => undefined,
			stroke: () => undefined
		} as unknown as CanvasRenderingContext2D)
	})

	afterEach(() => {
		act(() => root.unmount())
		vi.restoreAllMocks()
	})

	const show = (window: ReturnType<typeof popup>) => {
		const ink = createInkStore()
		const ratios: number[] = []
		const link = { view: () => undefined, resize: (ratio: number) => ratios.push(ratio) } as unknown as ShowMirrorLink
		const host = window.doc.createElement("div")

		window.doc.body.append(host)
		root = createRoot(host)
		ink.setTool("pen")
		ink.begin(slide, 0, 0)
		act(() =>
			root.render(
				<ShowMirrorView
					link={link}
					size={size}
					label="Current slide"
					screen="slide"
					overlay={
						<InkLayer
							store={ink}
							slide={slide}
							size={size}
						/>
					}
				/>
			)
		)

		return { ratios, pen: () => host.querySelectorAll("canvas")[1]?.width }
	}

	it("copies the slide and draws its ink at the new density, change after change", () => {
		const window = popup(1, true)
		const { ratios, pen } = show(window)

		expect(ratios.at(-1)).toBe(1)
		expect(pen()).toBe(400)
		act(() => window.moveTo(2, "(resolution: 1dppx)"))
		expect(ratios.at(-1)).toBe(2)
		expect(pen()).toBe(800)
		act(() => window.moveTo(1.5, "(resolution: 2dppx)"))
		expect(ratios.at(-1)).toBe(1.5)
		expect(pen()).toBe(600)
		expect(window.listening().toSorted()).toEqual(["(resolution: 1.5dppx)", "resize"])
		act(() => root.unmount())
		expect(window.listening()).toEqual([])
	})

	it("follows the window's resize where it has no media queries", () => {
		const window = popup(1, false)
		const { ratios, pen } = show(window)

		act(() => window.moveTo(2, "resize"))
		expect(ratios.at(-1)).toBe(2)
		expect(pen()).toBe(800)
	})
})
