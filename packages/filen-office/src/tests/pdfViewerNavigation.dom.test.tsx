// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PDF_BASE_SCALE, PDF_PAGE_EVICT_MARGIN_PX, PDF_PAGE_RENDER_MARGIN_PX, type PdfPage, type PdfViewport } from "../dom/pdf/index"
import { PdfPages, usePdfViewer, type PdfDomDocument, type PdfJsDom, type PdfTextLayerParams, type PdfViewer } from "../react/pdf/index"

// Navigation over pages of several sizes in a stubbed layout: pages stacked (or two a row in a spread) with their slots'
// own inline sizes, a scroller that scrolls, and a ResizeObserver fired by hand.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

type Size = readonly [number, number]

const WIDTH = 1032
const VIEW = { width: WIDTH, height: 832 }
const GAP = 16

const scroll = { top: 0, left: 0 }
// The smooth scrolls started, by where they go; the tests move the view themselves.
const smooth: number[] = []
const matches: Element[] = []
const resized = new Set<ResizeObserverCallback>()
const intersections: { readonly callback: IntersectionObserverCallback; readonly margin: string | undefined }[] = []
const roots: Root[] = []
let host: HTMLDivElement
let viewer: PdfViewer | null = null

function viewport([width, height]: Size, scale: number): PdfViewport {
	return {
		viewBox: [0, 0, width, height],
		userUnit: 1,
		scale,
		rotation: 0,
		offsetX: 0,
		offsetY: 0,
		transform: [scale, 0, 0, -scale, 0, height * scale],
		width: width * scale,
		height: height * scale,
		rawDims: {},
		clone: () => viewport([width, height], scale),
		convertToViewportPoint: (x: number, y: number) => [x * scale, (height - y) * scale],
		convertToPdfPoint: (x: number, y: number) => [x, y]
	}
}

function fakeDocument(sizes: readonly Size[], texts: readonly string[] = []): PdfDomDocument {
	const pages = sizes.map((size, index) => {
		const items = [{ str: texts[index] ?? "", hasEOL: false }]
		const page: PdfPage<ReadableStream> = {
			userUnit: 1,
			rotate: 0,
			getViewport: ({ scale }: { scale: number }) => viewport(size, scale),
			render: () => ({ promise: Promise.resolve(), cancel: () => undefined }),
			cleanup: () => true,
			streamTextContent: () => items as unknown as ReadableStream,
			getTextContent: () => Promise.resolve({ items }),
			getAnnotations: () => Promise.resolve([])
		}

		return page
	})

	return {
		numPages: pages.length,
		getPage: n => Promise.resolve(pages[n - 1] as PdfPage<ReadableStream>),
		getDestination: () => Promise.resolve(null),
		getPageIndex: () => Promise.resolve(0),
		getOutline: () => Promise.resolve(null),
		getMetadata: () => Promise.resolve({ info: {} })
	}
}

class FakeTextLayer {
	static cleanup(): void {
		// Nothing measured.
	}

	readonly textDivs: HTMLElement[] = []
	readonly textContentItemsStr: string[] = []
	private readonly params: PdfTextLayerParams

	constructor(params: PdfTextLayerParams) {
		this.params = params
	}

	update(): void {
		// Laid out once.
	}

	render(): Promise<void> {
		for (const item of this.params.textContentSource as unknown as { str: string }[]) {
			const span = document.createElement("span")

			span.textContent = item.str
			this.textDivs.push(span)
			this.textContentItemsStr.push(item.str)
			this.params.container.append(span)
		}

		return Promise.resolve()
	}

	cancel(): void {
		// Renders synchronously.
	}
}

function pageElement(page: number): HTMLElement {
	const element = host.querySelector<HTMLElement>(`[data-page="${String(page)}"]`)

	if (element === null) throw new Error(`no page ${String(page)}`)

	return element
}

function scroller(): HTMLElement {
	return host.firstElementChild as HTMLElement
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
	return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top } as DOMRect
}

// Around the pages: a presentation shows one at a time (pdf.css).
function pageGap(): number {
	return document.fullscreenElement === scroller() ? VIEW.height : GAP
}

// A page's box in the scrolled content: rows as tall as their tallest page, each page in the middle of its row.
function pageBox(page: number): DOMRect {
	const across = (pageElement(1).parentElement?.dataset["spread"] ?? "none") === "none" ? 1 : 2
	const height = (element: HTMLElement): number => parseFloat(element.style.height)
	const row = Math.floor((page - 1) / across)
	const pages = [...host.querySelectorAll<HTMLElement>("[data-page]")]
	const rowHeight = (index: number): number => Math.max(...pages.slice(index * across, (index + 1) * across).map(height))
	const gap = pageGap()
	let top = gap

	for (let above = 0; above < row; above++) top += rowHeight(above) + gap

	const element = pageElement(page)
	const width = parseFloat(element.style.width)

	return rect(Math.max(0, (VIEW.width - width) / 2), top + (rowHeight(row) - height(element)) / 2, width, height(element))
}

function documentHeight(): number {
	const pages = host.querySelectorAll("[data-page]").length

	return pages === 0 ? VIEW.height : pageBox(pages).bottom + pageGap()
}

// The scroll position that shows the document's end.
function end(): number {
	return Math.max(0, documentHeight() - VIEW.height)
}

// Within the document's height. The scroll event follows in the next frame, as a browser's does.
function scrollTo(top: number): void {
	const target = scroller()
	const reached = Math.min(Math.max(0, top), end())

	if (reached === scroll.top) return

	scroll.top = reached
	setTimeout(() => target.dispatchEvent(new Event("scroll")), 0)
}

// A layout that made the document shorter has moved the view up to its new end before anything reads it.
function layOut(): void {
	if (scroll.top > end()) scrollTo(scroll.top)
}

async function wait(ms = 0): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, ms)))
}

async function settle(): Promise<void> {
	for (let k = 0; k < 6; k++) await wait()
}

// Past the pause that ends a scroll.
async function rest(): Promise<void> {
	await settle()
	await wait(200)
	await settle()
}

// The column's size changed: the browser's observers run before it paints.
async function resize(): Promise<void> {
	act(() => {
		for (const callback of resized) callback([], {} as ResizeObserver)
	})
	await settle()
}

// The page comes near the view: it is read and its slot takes its own size.
async function near(page: number): Promise<void> {
	act(() => {
		for (const margin of [`${String(PDF_PAGE_EVICT_MARGIN_PX)}px 0px`, undefined, `${String(PDF_PAGE_RENDER_MARGIN_PX)}px 0px`]) {
			for (const entry of intersections) {
				if (entry.margin !== margin) continue

				entry.callback(
					[{ target: pageElement(page), isIntersecting: true, intersectionRatio: 1 } as unknown as IntersectionObserverEntry],
					{} as IntersectionObserver
				)
			}
		}
	})
	await settle()
	await resize()
}

function topInView(page: number): number {
	return pageElement(page).getBoundingClientRect().top
}

function dispatch(command: Parameters<PdfViewer["dispatch"]>[0]): void {
	act(() => viewer?.dispatch(command))
}

function Viewer({ document: pdf }: { document: PdfDomDocument }) {
	const current = usePdfViewer(pdf)

	viewer = current

	return (
		<PdfPages
			pdfjs={{ TextLayer: FakeTextLayer } as unknown as PdfJsDom}
			{...current.pages}
			pageLabel={page => String(page)}
		/>
	)
}

async function mount(pdf: PdfDomDocument): Promise<void> {
	const root = createRoot(host)

	roots.push(root)
	act(() => root.render(<Viewer document={pdf} />))
	await settle()
	await resize()
}

beforeEach(() => {
	scroll.top = 0
	scroll.left = 0
	smooth.length = 0
	matches.length = 0
	resized.clear()
	intersections.length = 0
	host = document.createElement("div")
	document.body.append(host)

	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
				intersections.push({ callback, margin: options?.rootMargin })
			}

			observe(): void {
				// Fired by hand.
			}

			unobserve(): void {
				// Fired by hand.
			}

			disconnect(): void {
				// Fired by hand.
			}
		}
	)
	vi.stubGlobal(
		"ResizeObserver",
		class {
			private readonly callback: ResizeObserverCallback

			constructor(callback: ResizeObserverCallback) {
				this.callback = callback
				resized.add(callback)
			}

			observe(): void {
				// Fired by hand.
			}

			disconnect(): void {
				resized.delete(this.callback)
			}
		}
	)
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
	vi.stubGlobal("cancelAnimationFrame", (frame: number) => clearTimeout(frame))
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => VIEW.width)
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => VIEW.height)
	vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
		if (this !== host.firstElementChild) return 0

		layOut()

		return scroll.top
	})
	vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
		return this === host.firstElementChild ? documentHeight() : 0
	})
	vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
		if (this === host.firstElementChild) scrollTo(value)
	})
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		if (this === host.firstElementChild) return rect(0, 0, VIEW.width, VIEW.height)

		const page = Number((this as HTMLElement).dataset["page"] ?? 0)

		if (page === 0) return rect(0, 0, 0, 0)

		layOut()

		const box = pageBox(page)

		return rect(box.left - scroll.left, box.top - scroll.top, box.width, box.height)
	})
	vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, options?: boolean | ScrollIntoViewOptions) {
		const page = Number((this as HTMLElement).dataset["page"] ?? 0)

		if (page === 0) {
			matches.push(this)

			return
		}

		if (typeof options === "object" && options.behavior === "smooth") smooth.push(pageBox(page).top)
		else scrollTo(pageBox(page).top)
	})
	vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, options?: ScrollToOptions | number) {
		if (typeof options !== "object") return

		if (options.behavior === "smooth") smooth.push(options.top ?? 0)
		else scrollTo(options.top ?? 0)
	})
})

afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount())

	host.remove()
	viewer = null
})

const PORTRAIT: Size = [200, 400]
const LANDSCAPE: Size = [400, 200]
const HEIGHT = 400 * PDF_BASE_SCALE
const SHORT = 200 * PDF_BASE_SCALE

// A cover of another size than every page after it, which are laid out at its size until read.
function withCover(cover: Size, others: Size, count: number): Size[] {
	return Array.from({ length: count }, (_, index) => (index === 0 ? cover : others))
}

describe("going to a page of a document with several page sizes", () => {
	it("stays on the page once the pages above it take their own size, whether they grow or shrink", async () => {
		for (const [cover, others] of [
			[LANDSCAPE, PORTRAIT],
			[PORTRAIT, LANDSCAPE]
		] as const) {
			await mount(fakeDocument(withCover(cover, others, 12)))
			dispatch({ type: "page.goto", page: 9, instant: true })
			expect(topInView(9)).toBe(0)

			await near(9)
			expect(topInView(9)).toBe(0)
			await near(8)
			expect(pageElement(8).style.height).toBe(`${String(others[1] * PDF_BASE_SCALE)}px`)
			expect(topInView(9)).toBe(0)

			// Also after the scroll came to rest.
			await rest()
			await near(7)
			expect(topInView(9)).toBe(0)
			expect(smooth).toEqual([])

			for (const root of roots.splice(0)) act(() => root.unmount())

			scroll.top = 0
		}
	})

	it("lets a smooth scroll run while pages change size, and goes on to where the page is once it stopped", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))
		dispatch({ type: "page.goto", page: 5 })

		const end = pageBox(5).top

		expect(smooth).toEqual([end])

		act(() => scrollTo(300))
		await near(2)
		await near(3)
		expect(scroll.top).toBe(300)
		expect(smooth).toHaveLength(1)

		// Ends where page 5 was, two pages' growth short of it: the rest is less than a view away.
		act(() => scrollTo(end))
		await rest()
		expect(smooth).toEqual([end, end + 2 * (HEIGHT - SHORT)])
		act(() => scrollTo(smooth[1] ?? 0))
		await rest()
		expect(topInView(5)).toBe(0)

		// Arrived: a page read late no longer scrolls visibly.
		await near(4)
		expect(topInView(5)).toBe(0)
		expect(smooth).toHaveLength(2)
	})

	it("goes on to the page when an earlier scroll ends just as the new one starts", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))
		act(() => scrollTo(100))
		await settle()
		await wait(90)
		dispatch({ type: "page.goto", page: 5 })

		const end = pageBox(5).top

		// The earlier scroll's pause is over before the new scroll moves the view.
		await wait(90)
		act(() => scrollTo(end))
		await near(2)
		await near(3)
		await rest()
		expect(smooth).toEqual([end, end + 2 * (HEIGHT - SHORT)])
		act(() => scrollTo(smooth[1] ?? 0))
		await rest()
		expect(topInView(5)).toBe(0)
	})

	it("jumps the rest when a smooth scroll stopped more than a view short", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))
		dispatch({ type: "page.goto", page: 9 })

		const end = pageBox(9).top

		for (let page = 2; page <= 7; page++) await near(page)

		act(() => scrollTo(end))
		await rest()
		expect(smooth).toEqual([end])
		expect(topInView(9)).toBe(0)
	})

	it("keeps a destination's point at the view's top", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))
		dispatch({ type: "page.goto", page: 9, top: 300, instant: true })
		await settle()

		const down = (400 - 300) * PDF_BASE_SCALE

		expect(topInView(9)).toBe(-down)
		await near(8)
		await near(9)
		expect(topInView(9)).toBe(-down)
	})

	it("reaches the last page's top once that page is as tall as it is", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, [200, 800], 6)))

		dispatch({ type: "page.last" })
		// The view ends with the document.
		expect(topInView(6)).toBeGreaterThan(0)
		await rest()
		await near(6)
		expect(topInView(6)).toBe(0)
	})

	it("leaves the view to the reader who scrolls on, and to a match found", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12), ["", "", "", "needle"]))
		dispatch({ type: "page.goto", page: 9 })
		act(() => scrollTo(400))
		act(() => {
			scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }))
			scrollTo(420)
		})
		await near(2)
		await rest()
		expect(smooth).toHaveLength(1)
		expect(viewer?.state.page).toBeLessThan(4)

		dispatch({ type: "page.goto", page: 9 })
		dispatch({ type: "find.open" })
		dispatch({ type: "find.query", query: "needle" })
		await settle()
		expect(topInView(4)).toBe(0)
		await near(3)
		await rest()
		expect(smooth).toHaveLength(2)
		expect(topInView(4)).toBe(0)
	})
})

describe("scrolling past pages of another size", () => {
	it("keeps the page in view in place as a page above it takes its own size", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))
		act(() => {
			scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }))
			scrollTo(pageBox(9).top - 30)
		})
		await settle()
		await near(9)

		for (const [page, scrolled] of [
			[8, 0],
			[7, 100]
		] as const) {
			act(() => scrollTo(scroll.top - scrolled))

			const shown = topInView(9)

			await near(page)
			expect(topInView(9)).toBe(shown)
		}
	})

	it("stays at the document's end as the last pages turn out shorter", async () => {
		for (const sizes of [
			withCover(PORTRAIT, LANDSCAPE, 12),
			Array.from({ length: 12 }, (_, index) => (index === 9 || index === 10 ? LANDSCAPE : PORTRAIT))
		]) {
			await mount(fakeDocument(sizes))
			act(() => {
				scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }))
				scrollTo(Infinity)
			})
			await settle()

			for (const page of [12, 11, 10]) {
				await near(page)
				expect(scroll.top).toBe(end())
			}

			for (const root of roots.splice(0)) act(() => root.unmount())

			scroll.top = 0
		}
	})

	it("keeps the page in view in place near the end, where a shorter document moves the view", async () => {
		await mount(fakeDocument(withCover(PORTRAIT, LANDSCAPE, 12)))
		act(() => scrollTo(Infinity))
		await settle()
		await near(12)
		await near(11)
		act(() => scrollTo(scroll.top - 60))
		await settle()

		const shown = topInView(12)

		await near(10)
		await near(9)
		expect(topInView(12)).toBe(shown)
		expect(scroll.top).toBe(end() - 60)
	})

	it("stays at the end just scrolled to as a page above turns out shorter in the same frame", async () => {
		await mount(fakeDocument(withCover(PORTRAIT, LANDSCAPE, 12)))
		act(() => scrollTo(end() - 700))
		await settle()
		expect(viewer?.state.page).toBe(11)

		act(() => scrollTo(Infinity))
		await near(10)
		expect(scroll.top).toBe(end())
	})

	it("stays at the document's start as pages in view take their own size", async () => {
		await mount(fakeDocument([LANDSCAPE, PORTRAIT, PORTRAIT, [400, 600], PORTRAIT, PORTRAIT]))
		dispatch({ type: "zoom.set", scale: 0.6 })
		await resize()

		// Page 4 now takes the most of the view.
		await near(4)
		expect(viewer?.state.page).toBe(4)
		await near(2)
		await near(3)
		expect(scroll.top).toBe(0)
		expect(topInView(1)).toBeGreaterThan(0)
	})

	it("lets the browser's own scroll to the start run, and ends at the start", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))

		for (const stops of [0, 40]) {
			act(() => {
				scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }))
				scrollTo(pageBox(9).top)
			})
			await settle()
			act(() => {
				scroller().dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }))
				scrollTo(pageBox(5).top)
			})

			const passed = scroll.top

			await near(stops === 0 ? 4 : 3)
			expect(scroll.top).toBe(passed)

			act(() => scrollTo(stops))
			await rest()
			expect(smooth).toEqual(stops === 0 ? [] : [0])
			act(() => scrollTo(0))
			await rest()
			await near(2)
			expect(scroll.top).toBe(0)
		}

		// The reader scrolls on.
		act(() => {
			scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }))
			scrollTo(300)
		})
		await rest()
		expect(scroll.top).toBe(300)
		expect(smooth).toHaveLength(1)
	})

	it("goes on to the end after the browser's own scroll there, once the last pages turn out taller", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))

		const before = end()

		act(() => {
			scroller().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }))
			scrollTo(before)
		})
		await near(12)
		await rest()
		expect(smooth).toEqual([before + HEIGHT - SHORT])
		act(() => scrollTo(Infinity))
		await rest()
		await near(11)
		expect(scroll.top).toBe(end())
	})

	it("counts a spread's rows, not its pages", async () => {
		await mount(fakeDocument(withCover(LANDSCAPE, PORTRAIT, 12)))
		dispatch({ type: "view.spread", mode: "odd" })
		await resize()
		act(() => scrollTo(pageBox(5).top))
		await settle()
		await near(3)
		expect(topInView(5)).toBe(0)
		// The other page of the row, which is as tall already.
		await near(4)
		expect(topInView(5)).toBe(0)
	})

	it("adds nothing to a zoom, whose own anchor is put back", async () => {
		await mount(fakeDocument([PORTRAIT, PORTRAIT, PORTRAIT, PORTRAIT]))
		act(() => scrollTo(pageBox(3).top - 100))
		await settle()

		const centre = (): number => (VIEW.height / 2 - topInView(3)) / pageBox(3).height
		const before = centre()

		dispatch({ type: "zoom.in" })
		expect(centre()).toBeCloseTo(before, 6)
		await resize()
		expect(centre()).toBeCloseTo(before, 6)
	})
})

describe("presenting pages of several sizes", () => {
	const WIDE = (VIEW.width - 32) / 400
	const TALL = (VIEW.height - 32) / 400

	async function present(on: boolean): Promise<void> {
		Object.defineProperty(document, "fullscreenElement", { value: on ? scroller() : null, configurable: true })
		act(() => {
			document.dispatchEvent(new Event("fullscreenchange"))
		})
		await settle()
	}

	async function press(key: string): Promise<void> {
		act(() => {
			scroller().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
		})
		await settle()
	}

	afterEach(() => {
		VIEW.width = WIDTH
		Reflect.deleteProperty(document, "fullscreenElement")
	})

	it("fits each page stepped to, in either order, and puts the zoom back on leaving", async () => {
		await mount(fakeDocument([LANDSCAPE, PORTRAIT, LANDSCAPE]))
		await present(true)
		expect(viewer?.state.scale).toBe(WIDE)

		for (const [key, page, scale] of [
			["ArrowRight", 2, TALL],
			["ArrowRight", 3, WIDE],
			["ArrowLeft", 2, TALL]
		] as const) {
			await press(key)
			expect(viewer?.state.scale).toBe(scale)
			expect(topInView(page)).toBe(0)
			await rest()
			expect(viewer?.state).toMatchObject({ page, scale, zoomMode: "fitPage" })
		}

		await present(false)
		expect(viewer?.state.scale).toBe(PDF_BASE_SCALE)
	})

	it("steps and goes to a page at once, so that it is shown at its own size", async () => {
		await mount(fakeDocument([LANDSCAPE, PORTRAIT, LANDSCAPE, PORTRAIT]))
		await present(true)

		for (const [command, page, scale] of [
			[{ type: "page.next" }, 2, TALL],
			[{ type: "page.goto", page: 3 }, 3, WIDE],
			[{ type: "page.next" }, 4, TALL],
			[{ type: "page.previous" }, 3, WIDE]
		] as const) {
			dispatch(command)
			await settle()
			await near(page)
			await rest()
			expect(viewer?.state).toMatchObject({ page, scale })
			expect(topInView(page)).toBe(0)
		}

		expect(smooth).toEqual([])
	})

	it("fits the page a scroll, a link's destination or a match ends on", async () => {
		await mount(fakeDocument([LANDSCAPE, PORTRAIT, LANDSCAPE, PORTRAIT], ["", "", "", "needle"]))
		await present(true)

		// Not while the scroll runs.
		act(() => scrollTo(pageBox(2).top))
		await settle()
		expect(viewer?.state).toMatchObject({ page: 2, scale: WIDE })
		await rest()
		expect(viewer?.state).toMatchObject({ page: 2, scale: TALL })

		act(() => viewer?.pages.onNavigate({ page: 3, left: 0, top: 20 }))
		await rest()
		expect(viewer?.state).toMatchObject({ page: 3, scale: WIDE })
		expect(topInView(3)).toBe(0)

		dispatch({ type: "find.open" })
		dispatch({ type: "find.query", query: "needle" })
		await settle()
		await rest()
		expect(viewer?.state).toMatchObject({ page: 4, scale: TALL })
	})

	it("keeps no page to go back to after a step to one of the same size", async () => {
		await mount(fakeDocument([LANDSCAPE, LANDSCAPE, LANDSCAPE]))
		await present(true)
		await press("ArrowRight")
		await rest()
		expect(viewer?.state).toMatchObject({ page: 2, scale: WIDE })

		dispatch({ type: "zoom.fitWidth" })
		await settle()
		act(() => scrollTo(pageBox(3).top))
		await rest()

		VIEW.width = 632
		await resize()
		expect(viewer?.state.scale).toBe(600 / 400)
		expect(viewer?.state.page).toBe(3)
	})

	it("keeps a zoom the reader chose", async () => {
		await mount(fakeDocument([LANDSCAPE, PORTRAIT]))
		await present(true)
		dispatch({ type: "zoom.set", scale: 1 })
		await press("ArrowRight")
		await rest()
		expect(viewer?.state).toMatchObject({ page: 2, scale: 1, zoomMode: "custom" })
	})
})

describe("find after closing and opening the bar again", () => {
	function search(query: string): void {
		dispatch({ type: "find.open" })
		dispatch({ type: "find.query", query })
	}

	it("scrolls to the first match on a page shown", async () => {
		await mount(fakeDocument([PORTRAIT], ["needle thread"]))
		await near(1)
		search("needle")
		await settle()
		expect(matches.map(element => element.textContent)).toEqual(["needle"])
		dispatch({ type: "find.close" })
		search("thread")
		await settle()
		expect(viewer?.state.find).toMatchObject({ count: 1, active: 0 })
		expect(matches.map(element => element.textContent)).toEqual(["needle", "thread"])
	})

	it("scrolls to the page of a match with no view", async () => {
		await mount(fakeDocument([PORTRAIT, PORTRAIT, PORTRAIT, PORTRAIT, PORTRAIT], ["needle", "", "thread"]))
		await near(1)
		search("needle")
		await settle()
		dispatch({ type: "find.close" })
		search("thread")
		await settle()
		expect(viewer?.state.find).toMatchObject({ count: 1, active: 0 })
		expect(topInView(3)).toBe(0)
	})
})
