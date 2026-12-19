// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SlideRef } from "@filen/office/core/presentation"
import type { PresentationSessionApi, SlideRender } from "@filen/office/dom/presentation"

// The print's sheets: full-page slides one per sheet of the slide's size, notes pages at the notes size with the slide
// placed where the notes page puts it (between its layers), handouts several framed slides per sheet; grayscale and
// frames on request. The compositor and the print root are stood in for: what is checked is where things go.

const mocks = vi.hoisted(() => ({
	pages: [] as { size: { width: number; height: number; unit: string }; page: HTMLDivElement }[],
	painted: [] as { render: unknown; page: unknown }[],
	released: { count: 0 },
	print: vi.fn(() => Promise.resolve()),
	dispose: vi.fn()
}))

vi.mock("@/lib/print/printRoot", () => ({
	createPrintRoot: () => ({
		addPage: (size: { width: number; height: number; unit: string }) => {
			const page = document.createElement("div")

			mocks.pages.push({ size, page })

			return page
		},
		keepUrl: () => undefined,
		print: mocks.print,
		dispose: mocks.dispose
	})
}))

vi.mock("@filen/office/react/presentation", () => ({
	paintSlide: (render: SlideRender, context: { page?: unknown }) => {
		const root = document.createElement("div")

		root.dataset["render"] = String(render.ref)

		for (let k = 0; k < render.layers.length; k++) {
			const layer = document.createElement("div")

			layer.setAttribute("data-fo-layer", String(k))
			root.append(layer)
		}

		mocks.painted.push({ render, page: context.page })

		return {
			root,
			release: () => {
				mocks.released.count++
			}
		}
	}
}))

const { printDeck } = await import("@/features/presentation/print/printDeck")

const SIZE = { cx: 9144000, cy: 5143500 }
const NOTES = { cx: 6858000, cy: 9144000 }

function render(ref: number, layers: number, width = 960, height = 540): SlideRender {
	return { ref, index: ref, background: { width, height }, layers: Array.from({ length: layers }, () => ({})) } as unknown as SlideRender
}

// `master`: the deck has a handout master (rendered per page as 900 + its page number).
function session(master = false): PresentationSessionApi {
	return {
		render: (refs: readonly SlideRef[]) => Promise.resolve(refs.map(ref => render(ref, 1))),
		handoutMaster: (pageNumber: number) =>
			Promise.resolve(
				master ? { page: { render: render(900 + pageNumber, 2, 720, 960), kinds: [] }, width: 720, height: 960 } : null
			),
		notesPage: (ref: SlideRef) =>
			Promise.resolve({
				page: { render: render(100 + ref, 3), kinds: [] },
				width: 720,
				height: 960,
				slideBox: { x: 120, y: 72, width: 480, height: 360 },
				slideAfter: 1
			})
	} as unknown as PresentationSessionApi
}

beforeEach(() => {
	mocks.pages.length = 0
	mocks.painted.length = 0
	mocks.released.count = 0
	vi.clearAllMocks()
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
		callback()

		return 0
	})
})

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("printDeck", () => {
	it("prints full-page slides one per sheet of the slide's size, framed and grayscale on request", async () => {
		await printDeck({
			session: session(),
			slides: [1, 2] as SlideRef[],
			size: SIZE,
			notesSize: NOTES,
			layout: { kind: "slides" },
			grayscale: true,
			frame: true,
			signal: new AbortController().signal
		})

		expect(mocks.pages.map(entry => entry.size)).toEqual([
			{ width: 960, height: 540, unit: "px" },
			{ width: 960, height: 540, unit: "px" }
		])
		expect(mocks.pages[0]?.page.style.filter).toBe("grayscale(1)")
		expect(mocks.pages[0]?.page.lastElementChild?.getAttribute("style")).toContain("border: 1px solid")
		expect(mocks.print).toHaveBeenCalledOnce()
		expect(mocks.released.count).toBe(2)
	})

	it("prints a notes page per slide at the notes size, the slide fitted into its box between the page's layers", async () => {
		await printDeck({
			session: session(),
			slides: [1] as SlideRef[],
			size: SIZE,
			notesSize: NOTES,
			layout: { kind: "notes" },
			signal: new AbortController().signal
		})

		expect(mocks.pages.map(entry => entry.size)).toEqual([{ width: 720, height: 960, unit: "px" }])
		expect(mocks.painted[0]?.page).toEqual({ width: 720, height: 960 })

		const notes = mocks.pages[0]?.page.firstElementChild
		const children = [...(notes?.children ?? [])]

		expect(notes?.getAttribute("data-render")).toBe("101")
		// Layer 0, the slide, then layers 1 and 2.
		expect(children[0]?.getAttribute("data-fo-layer")).toBe("0")
		expect(children[1]?.querySelector("[data-render='1']")).not.toBeNull()
		expect(children[2]?.getAttribute("data-fo-layer")).toBe("1")

		const holder = children[1] as HTMLElement

		// 960 x 540 fitted into 480 x 360: 480 x 270, centred vertically.
		expect([holder.style.left, holder.style.top, holder.style.width, holder.style.height]).toEqual(["120px", "117px", "480px", "270px"])
		expect(mocks.released.count).toBe(2)
	})

	it("prints handouts several framed slides per sheet of the notes size", async () => {
		await printDeck({
			session: session(),
			slides: [1, 2, 3, 4, 5] as SlideRef[],
			size: SIZE,
			notesSize: NOTES,
			layout: { kind: "handouts", perPage: 4 },
			signal: new AbortController().signal
		})

		expect(mocks.pages.map(entry => entry.size)).toEqual([
			{ width: 720, height: 960, unit: "px" },
			{ width: 720, height: 960, unit: "px" }
		])
		expect(mocks.pages[0]?.page.querySelectorAll("[data-render]")).toHaveLength(4)
		expect(mocks.pages[1]?.page.querySelectorAll("[data-render]")).toHaveLength(1)
		expect(mocks.pages[0]?.page.innerHTML).toContain("border: 1px solid")
	})

	it("draws each handout sheet over the handout master rendered for its page number", async () => {
		await printDeck({
			session: session(true),
			slides: [1, 2, 3, 4, 5] as SlideRef[],
			size: SIZE,
			notesSize: NOTES,
			layout: { kind: "handouts", perPage: 4 },
			signal: new AbortController().signal
		})

		// The master first (under the slides), at the sheet's size.
		expect(mocks.pages[0]?.page.firstElementChild?.getAttribute("data-render")).toBe("901")
		expect(mocks.pages[1]?.page.firstElementChild?.getAttribute("data-render")).toBe("902")
		expect(mocks.pages[0]?.page.querySelectorAll("[data-render]")).toHaveLength(5)
		expect(mocks.painted.find(entry => (entry.render as SlideRender).ref === (901 as SlideRef))?.page).toEqual({
			width: 720,
			height: 960
		})
		expect(mocks.released.count).toBe(7)
	})

	it("rules lines beside each slide of the 3-per-page handout", async () => {
		await printDeck({
			session: session(),
			slides: [1] as SlideRef[],
			size: SIZE,
			notesSize: NOTES,
			layout: { kind: "handouts", perPage: 3 },
			signal: new AbortController().signal
		})

		expect(mocks.pages[0]?.page.querySelectorAll("div[style*='border-top']").length).toBeGreaterThan(0)
	})
})
