// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	PDF_PAGE_EVICT_MARGIN_PX,
	PDF_PAGE_RENDER_MARGIN_PX,
	PDF_ZOOM_RENDER_DELAY_MS,
	type PdfPage,
	type PdfRenderParams,
	type PdfViewport
} from "../dom/pdf/index"
import {
	paintMatches,
	PdfPages,
	RESIDENT_IDLE_MS,
	usePdfDocument,
	usePdfViewer,
	type PdfDocumentHandle,
	type PdfDocumentOptions,
	type PdfDomDocument,
	type PdfJsDom,
	type PdfTextLayerParams,
	type PdfViewer
} from "../react/pdf/index"

// The headless pages and hooks against a stand-in pdf.js: one pair of observers for every page, the render gate
// and eviction, links through the shared policy, the password loop on one task, and find painted into the text
// layer.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

interface FakePage extends PdfPage<ReadableStream> {
	readonly render: ReturnType<typeof vi.fn<(params: PdfRenderParams) => { promise: Promise<void>; cancel: () => void }>>
	readonly cleanup: ReturnType<typeof vi.fn<() => boolean>>
	readonly getViewport: ReturnType<typeof vi.fn<(params: { scale: number; rotation?: number }) => PdfViewport>>
	readonly getAnnotations: ReturnType<typeof vi.fn<() => Promise<unknown[]>>>
}

function textItems(text: readonly string[]): object[] {
	return text.map(str => ({ str, hasEOL: false }))
}

// A page 100 wide and `tall` high, turned by `rotation`.
function viewport(scale: number, rotation = 0, tall = 100): PdfViewport {
	const turned = rotation % 180 !== 0

	return {
		viewBox: [0, 0, 100, tall],
		userUnit: 1,
		scale,
		rotation,
		offsetX: 0,
		offsetY: 0,
		transform: [scale, 0, 0, -scale, 0, tall * scale],
		width: (turned ? tall : 100) * scale,
		height: (turned ? 100 : tall) * scale,
		rawDims: {},
		clone: () => viewport(scale, rotation, tall),
		convertToViewportPoint: (x: number, y: number) => [x, y],
		convertToPdfPoint: (x: number, y: number) => [x, y]
	}
}

function fakePage(text: readonly string[], annotations: unknown[] = [], tall = 100, rotate = 0): FakePage {
	return {
		userUnit: 1,
		rotate,
		getViewport: vi.fn(({ scale, rotation }: { scale: number; rotation?: number }) => viewport(scale, rotation ?? rotate, tall)),
		render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
		cleanup: vi.fn(() => true),
		// The stand-in text layer reads the items straight.
		streamTextContent: () => textItems(text) as unknown as ReadableStream,
		getTextContent: () => Promise.resolve({ items: textItems(text) }),
		getAnnotations: vi.fn(() => Promise.resolve(annotations))
	}
}

// Every text layer built, and every update() given to one.
const textLayers: FakeTextLayer[] = []

class FakeTextLayer {
	static readonly cleanup = vi.fn()
	readonly textDivs: HTMLElement[] = []
	readonly textContentItemsStr: string[] = []
	readonly updates: PdfViewport[] = []
	private readonly params: PdfTextLayerParams

	constructor(params: PdfTextLayerParams) {
		this.params = params
		textLayers.push(this)
	}

	update({ viewport }: { viewport: PdfViewport }): void {
		this.updates.push(viewport)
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

interface Opened {
	readonly params: unknown
	readonly destroy: ReturnType<typeof vi.fn>
	onPassword: unknown
	resolve: () => void
}

function fakePdfJs(
	pages: readonly FakePage[],
	destinations: Record<string, number> = {}
): { pdfjs: PdfJsDom; opened: Opened[]; document: PdfDomDocument } {
	const opened: Opened[] = []
	const document: PdfDomDocument = {
		numPages: pages.length,
		getPage: n => Promise.resolve(pages[n - 1] as FakePage),
		getDestination: id => Promise.resolve(id in destinations ? [{ page: destinations[id] }] : null),
		getPageIndex: ref => Promise.resolve((ref as { page: number }).page - 1),
		getOutline: () => Promise.resolve(null),
		getMetadata: () => Promise.resolve({ info: {} })
	}
	const pdfjs: PdfJsDom = {
		GlobalWorkerOptions: { workerSrc: "" },
		PDFDataRangeTransport: class {
			requestDataRange(): void {
				// Unused.
			}

			onDataRange(): void {
				// Unused.
			}

			abort(): void {
				// Unused.
			}
		},
		TextLayer: FakeTextLayer,
		getDocument(params) {
			let resolve: () => void = () => undefined
			const promise = new Promise<PdfDomDocument>(yes => {
				resolve = () => {
					yes(document)
				}
			})
			const task = { params, destroy: vi.fn(() => Promise.resolve()), onPassword: null as unknown, resolve, promise }

			opened.push(task)

			return task
		}
	}

	return { pdfjs, opened, document }
}

interface Observer {
	readonly callback: IntersectionObserverCallback
	readonly options: IntersectionObserverInit | undefined
	readonly elements: Set<Element>
}

const observers: Observer[] = []

class FakeIntersectionObserver {
	readonly entry: Observer

	constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
		this.entry = { callback, options, elements: new Set() }
		observers.push(this.entry)
	}

	observe(element: Element): void {
		this.entry.elements.add(element)
	}

	unobserve(element: Element): void {
		this.entry.elements.delete(element)
	}

	disconnect(): void {
		this.entry.elements.clear()
	}
}

const scrolled: Element[] = []
const roots: Root[] = []
let host: HTMLDivElement
const latest: { document: PdfDocumentHandle | null; viewer: PdfViewer | null } = { document: null, viewer: null }

beforeEach(() => {
	observers.length = 0
	scrolled.length = 0
	textLayers.length = 0
	FakeTextLayer.cleanup.mockClear()
	vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver)
	vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
		scrolled.push(this)
	})
	host = document.createElement("div")
	document.body.append(host)
})

afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount())

	document.body.innerHTML = ""
	latest.document = null
	latest.viewer = null
})

const SOURCE = { kind: "bytes", bytes: new Uint8Array([1]) } as const
const OPTIONS: PdfDocumentOptions = { worker: { kind: "script", src: "/worker.mjs" } }

function Viewer({ pdfjs, document: pdf }: { pdfjs: PdfJsDom; document: PdfDomDocument }) {
	const viewer = usePdfViewer(pdf)

	latest.viewer = viewer

	return (
		<PdfPages
			pdfjs={pdfjs}
			{...viewer.pages}
			pageLabel={(page, total) => `Page ${String(page)} of ${String(total)}`}
			classNames={{ textLayer: "text-layer", link: "link", canvas: painted => (painted ? "painted" : "blank") }}
			placeholder={<i className="placeholder" />}
		/>
	)
}

function Harness({ pdfjs }: { pdfjs: PdfJsDom }) {
	const handle = usePdfDocument(pdfjs, SOURCE, OPTIONS)

	latest.document = handle

	return handle.state.status === "ready" ? (
		<Viewer
			pdfjs={pdfjs}
			document={handle.state.document}
		/>
	) : (
		<p data-status={handle.state.status} />
	)
}

async function settle(): Promise<void> {
	for (let k = 0; k < 6; k++) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}

async function mount(pdfjs: PdfJsDom, opened: Opened[]): Promise<void> {
	const root = createRoot(host)

	roots.push(root)
	act(() => {
		root.render(<Harness pdfjs={pdfjs} />)
	})
	opened[0]?.resolve()
	await settle()
}

function pageElement(page: number): HTMLElement {
	const element = host.querySelector<HTMLElement>(`[data-page="${String(page)}"]`)

	if (element === null) throw new Error(`no page ${String(page)}`)

	return element
}

type ObserverKind = "render" | "evict" | "show"

function observer(kind: ObserverKind): Observer {
	const margin = kind === "show" ? undefined : `${String(kind === "render" ? PDF_PAGE_RENDER_MARGIN_PX : PDF_PAGE_EVICT_MARGIN_PX)}px 0px`
	const found = observers.find(entry => entry.options?.rootMargin === margin)

	if (found === undefined) throw new Error(`no ${kind} observer`)

	return found
}

function fire(kind: ObserverKind, page: number, isIntersecting: boolean, intersectionRatio = isIntersecting ? 1 : 0): void {
	const entry = observer(kind)

	act(() => {
		entry.callback(
			[{ target: pageElement(page), isIntersecting, intersectionRatio } as unknown as IntersectionObserverEntry],
			{} as IntersectionObserver
		)
	})
}

// The page in view: inside every observer's root.
async function show(page: number): Promise<void> {
	fire("evict", page, true)
	fire("show", page, true)
	fire("render", page, true)
	await settle()
}

describe("PdfPages", () => {
	it("watches every page with one set of observers", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)

		expect(observers).toHaveLength(3)
		expect(observer("render").elements.size).toBe(3)
		expect(observer("evict").elements.size).toBe(3)
		expect(observer("show").elements.size).toBe(3)
	})

	it("renders a page once it nears the view, without re-rendering its siblings", async () => {
		const pages = [fakePage([]), fakePage([]), fakePage([])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)

		const siblingViewports = pages[2]?.getViewport.mock.calls.length

		fire("evict", 2, true)
		expect(pages[1]?.render).not.toHaveBeenCalled()

		// Nearing the view without becoming the page most in view.
		fire("render", 2, true, 0)
		await settle()

		expect(pages[1]?.render).toHaveBeenCalledTimes(1)
		expect(pages[2]?.getViewport.mock.calls.length).toBe(siblingViewports)
		expect(pageElement(2).dataset["rendered"]).toBe("true")
	})

	it("releases a page's canvas, text layer and pdf.js resources once it is far from the view", async () => {
		const pages = [fakePage(["one"]), fakePage(["two"])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(2)

		const canvas = pageElement(2).querySelector("canvas")

		expect(pageElement(2).querySelector(".text-layer")?.textContent).toBe("two")

		fire("evict", 2, false)
		await settle()

		expect(pages[1]?.cleanup).toHaveBeenCalledTimes(1)
		expect(canvas?.width).toBe(0)
		// The page's view is gone; its sized slot stays, still watched.
		expect(pageElement(2).childElementCount).toBe(0)
		expect(pageElement(2).style.height).toBe("150px")
		expect(observer("evict").elements.has(pageElement(2))).toBe(true)
		expect(pageElement(2).dataset["rendered"]).toBe("false")
	})

	it("mounts a page view only near the view, so a zoom, a turn or a find re-renders none of the pages far from it", async () => {
		// Page 7 is twice as tall as the rest.
		const pages = Array.from({ length: 400 }, (_, index) => fakePage([`page ${String(index + 1)}`], [], index === 6 ? 200 : 100))
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)
		await show(7)
		fire("evict", 7, false)
		await settle()

		// Only page 1 holds a view; every other page is an empty, sized slot.
		expect(host.querySelectorAll("canvas")).toHaveLength(1)
		expect(host.querySelectorAll(".text-layer")).toHaveLength(1)
		expect(pageElement(400).childElementCount).toBe(0)

		const viewports = (): number => pages.slice(1).reduce((sum, page) => sum + page.getViewport.mock.calls.length, 0)
		const before = viewports()

		act(() => {
			latest.viewer?.dispatch({ type: "zoom.set", scale: 2 })
		})
		await settle()

		// No page but the mounted one is asked for a viewport; the slots still follow the zoom, a page read keeping its
		// own size while unmounted.
		expect(viewports()).toBe(before)
		expect(pageElement(400).style.width).toBe("200px")
		expect(pageElement(400).style.height).toBe("200px")
		expect(pageElement(7).style.height).toBe("400px")

		act(() => {
			latest.viewer?.dispatch({ type: "rotate.clockwise" })
		})
		await settle()

		expect(viewports()).toBe(before)
		expect(pageElement(7).style.width).toBe("400px")
		expect(pageElement(7).style.height).toBe("200px")

		act(() => {
			latest.viewer?.dispatch({ type: "find.open" })
			latest.viewer?.dispatch({ type: "find.query", query: "page 30" })
		})
		await settle()

		expect(viewports()).toBe(before)
		expect(host.querySelectorAll("canvas")).toHaveLength(1)
	})

	it("keeps a page's links and its revealed match across its view leaving and coming back", async () => {
		const pages = [fakePage(["one"]), fakePage(["needle"], [{ subtype: "Link", rect: [0, 0, 10, 10], url: "https://example.com/" }])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)

		act(() => {
			latest.viewer?.dispatch({ type: "find.open" })
			latest.viewer?.dispatch({ type: "find.query", query: "needle" })
		})
		await settle()
		await show(2)

		expect(scrolled.at(-1)?.textContent).toBe("needle")
		expect(pageElement(2).querySelectorAll("a")).toHaveLength(1)

		const scrolls = scrolled.length

		fire("evict", 2, false)
		await settle()
		await show(2)

		// Painted again, without scrolling the view back to a match already revealed, nor fetching the links again.
		expect(pageElement(2).querySelector(".highlight.selected")?.textContent).toBe("needle")
		expect(scrolled).toHaveLength(scrolls)
		expect(pages[1]?.getAnnotations).toHaveBeenCalledTimes(1)
		expect(pageElement(2).querySelectorAll("a")).toHaveLength(1)
	})

	it("removes pdf.js's measuring canvases once the last text layer goes, not while another stays", async () => {
		const pages = [fakePage(["one"]), fakePage(["two"])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)
		await show(2)
		fire("evict", 2, false)
		await settle()

		expect(textLayers).toHaveLength(2)
		expect(FakeTextLayer.cleanup).not.toHaveBeenCalled()

		for (const root of roots.splice(0)) act(() => root.unmount())
		await settle()

		expect(FakeTextLayer.cleanup).toHaveBeenCalledTimes(1)
	})

	it("renders allowed external links as new-tab anchors and drops the rest", async () => {
		const page = fakePage(
			[],
			[
				{ subtype: "Link", rect: [0, 0, 10, 10], url: "https://example.com/x" },
				{ subtype: "Link", rect: [0, 20, 10, 30], unsafeUrl: "javascript:alert(1)" }
			]
		)
		const { pdfjs, opened } = fakePdfJs([page])

		await mount(pdfjs, opened)
		await show(1)

		const links = pageElement(1).querySelectorAll("a")

		expect(links).toHaveLength(1)
		expect(links[0]?.getAttribute("href")).toBe("https://example.com/x")
		expect(links[0]?.getAttribute("target")).toBe("_blank")
		expect(links[0]?.getAttribute("rel")).toBe("noreferrer")
		expect(links[0]?.getAttribute("aria-label")).toBe("https://example.com/x")
		// The package's own classes (css/pdf.css positions the page and its links), joined with the host's.
		expect(pageElement(1).className).toBe("fo-pdf-page")
		expect(pageElement(1).querySelector(".fo-pdf-text-layer")?.classList.contains("text-layer")).toBe(true)
		expect(links[0]?.className).toBe("fo-pdf-link link")
	})

	it("follows an in-document link to the page its destination names", async () => {
		const first = fakePage([], [{ subtype: "Link", rect: [0, 0, 10, 10], dest: "chapter" }])
		const { pdfjs, opened } = fakePdfJs([first, fakePage([]), fakePage([])], { chapter: 3 })

		await mount(pdfjs, opened)
		await show(1)

		const link = pageElement(1).querySelector("a")

		expect(link?.getAttribute("aria-label")).toBe("Page 3 of 3")

		const click = new MouseEvent("click", { bubbles: true, cancelable: true })

		act(() => {
			link?.dispatchEvent(click)
		})

		expect(click.defaultPrevented).toBe(true)
		expect(scrolled).toEqual([pageElement(3)])
		// No href, so a middle click cannot open the host page in a new tab; Enter follows it as a link would.
		expect(link?.hasAttribute("href")).toBe(false)
		expect(link?.getAttribute("role")).toBe("link")

		act(() => {
			link?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
		})
		expect(scrolled).toEqual([pageElement(3), pageElement(3)])
	})

	it("puts a destination's point at the view's top at the current zoom and turn, and a newer navigation wins", async () => {
		const target = fakePage([], [], 200)

		// pdf.js's mapping for a 100 × 200 page at 0° and 90°.
		target.getViewport.mockImplementation(({ scale, rotation }) => ({
			...viewport(scale, rotation ?? 0, 200),
			convertToViewportPoint: (x: number, y: number) => (rotation === 90 ? [y * scale, x * scale] : [x * scale, (200 - y) * scale])
		}))

		const first = fakePage([], [{ subtype: "Link", rect: [0, 0, 10, 10], dest: [{ page: 2 }, { name: "XYZ" }, 20, 150, null] }])
		const { pdfjs, opened } = fakePdfJs([first, target])

		await mount(pdfjs, opened)
		await show(1)

		const scroller = host.firstElementChild as HTMLElement
		const scrollTo = vi.fn()
		const room = { width: 1000 }

		scroller.scrollTo = scrollTo as typeof scroller.scrollTo
		Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => 40 })
		Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => room.width })
		vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100, left: 0, width: 1000, height: 600 } as DOMRect)
		vi.spyOn(pageElement(2), "getBoundingClientRect").mockReturnValue({ top: 500, left: 30, width: 150, height: 300 } as DOMRect)

		act(() => {
			pageElement(1)
				.querySelector("a")
				?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
		})
		await settle()
		// The page's top in the scroller (500 - 100 + 40) plus the point's depth ((200 - 150) × 1.5); the page is
		// narrower than the view, so it stays across where it is.
		expect(scrollTo).toHaveBeenLastCalledWith({ top: 515, behavior: "auto" })
		expect(scrolled).not.toContain(pageElement(2))

		act(() => {
			latest.viewer?.dispatch({ type: "rotate.clockwise" })
		})
		await settle()
		room.width = 100
		act(() => {
			latest.viewer?.dispatch({ type: "page.goto", page: 2, left: 20, top: 150 })
		})
		await settle()
		expect(target.getViewport).toHaveBeenLastCalledWith({ scale: 1.5, rotation: 90 })
		// Turned: the PDF left is the depth (20 × 1.5), the top runs across (150 × 1.5) on a page wider than the view.
		expect(scrollTo).toHaveBeenLastCalledWith({ top: 470, left: 255, behavior: expect.any(String) as unknown })

		const calls = scrollTo.mock.calls.length

		act(() => {
			latest.viewer?.dispatch({ type: "page.goto", page: 2, top: 150 })
			latest.viewer?.dispatch({ type: "page.goto", page: 1 })
		})
		await settle()
		expect(scrollTo).toHaveBeenCalledTimes(calls)
		expect(scrolled.at(-1)).toBe(pageElement(1))
	})

	it("keeps a navigation's target as the page to keep in place while it still scrolls there", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)
		expect(latest.viewer?.anchorPage()).toBe(1)
		act(() => {
			latest.viewer?.dispatch({ type: "page.goto", page: 4 })
		})
		// The smooth scroll has not reached it: the page in view is still the first.
		expect(latest.viewer?.state.page).toBe(1)
		expect(latest.viewer?.anchorPage()).toBe(4)
	})

	it("jumps to a page without a smooth scroll when the host asks for an instant one", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)
		vi.stubGlobal("matchMedia", () => ({ matches: false }))

		const behaviors: (ScrollBehavior | undefined)[] = []

		vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
			this: Element,
			options?: boolean | ScrollIntoViewOptions
		) {
			behaviors.push(typeof options === "object" ? options.behavior : undefined)
		})
		act(() => {
			latest.viewer?.dispatch({ type: "page.goto", page: 3 })
		})
		act(() => {
			latest.viewer?.dispatch({ type: "page.goto", page: 2, instant: true })
		})
		await settle()
		expect(behaviors).toEqual(["smooth", "auto"])
	})

	it("zooms with Ctrl and the wheel, and leaves a plain wheel to scroll", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement
		const plain = new WheelEvent("wheel", { deltaY: -100, cancelable: true })
		const zoom = new WheelEvent("wheel", { deltaY: -100, cancelable: true })

		// happy-dom drops the modifier keys of a WheelEvent's init.
		Object.defineProperty(zoom, "ctrlKey", { value: true })

		act(() => {
			scroller.dispatchEvent(plain)
		})
		expect(latest.viewer?.state.zoom).toBe(100)

		act(() => {
			scroller.dispatchEvent(zoom)
		})
		expect(zoom.defaultPrevented).toBe(true)
		expect(latest.viewer?.state.zoom).toBe(111)
	})

	it("turns every page, its own /Rotate included, and paints the canvas and text layer again", async () => {
		const pages = [fakePage(["a"], [], 200), fakePage(["b"], [], 200, 90)]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)
		// Read once it nears the view.
		await show(2)
		expect(pageElement(1).style.width).toBe("150px")
		expect(pageElement(1).style.height).toBe("300px")

		const renders = pages[0]?.render.mock.calls.length ?? 0

		act(() => {
			latest.viewer?.dispatch({ type: "rotate.clockwise" })
		})
		await settle()
		expect(latest.viewer?.state.rotation).toBe(90)
		expect(pageElement(1).style.width).toBe("300px")
		expect(pageElement(1).style.height).toBe("150px")
		expect(pages[0]?.render.mock.calls.length).toBe(renders + 1)
		expect(pages[0]?.render.mock.calls.at(-1)?.[0].viewport.rotation).toBe(90)
		expect(pages[0]?.getViewport).toHaveBeenLastCalledWith({ scale: 1.5, rotation: 90 })
		// The page that turns itself by 90° ends up at 180°.
		expect(pages[1]?.getViewport).toHaveBeenLastCalledWith({ scale: 1.5, rotation: 180 })
		// The page in view stays in view.
		expect(scrolled.at(-1)).toBe(pageElement(1))

		act(() => {
			latest.viewer?.dispatch({ type: "rotate.counterClockwise" })
			latest.viewer?.dispatch({ type: "rotate.counterClockwise" })
		})
		await settle()
		expect(latest.viewer?.state.rotation).toBe(270)
	})

	it("fits the page in view to the width or whole, keeps fitting as the view resizes, and leaves it on a zoom", async () => {
		const resized: ResizeObserverCallback[] = []

		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(callback: ResizeObserverCallback) {
					resized.push(callback)
				}

				observe(): void {
					// Resizes are fired by hand.
				}

				disconnect(): void {
					resized.length = 0
				}
			}
		)

		const { pdfjs, opened } = fakePdfJs([fakePage([], [], 200)])

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement
		const room = { width: 232, height: 432 }

		Object.defineProperty(scroller, "clientWidth", { get: () => room.width })
		Object.defineProperty(scroller, "clientHeight", { get: () => room.height })

		act(() => {
			latest.viewer?.dispatch({ type: "zoom.fitWidth" })
		})
		await settle()
		// (232 - 2 × 16) / 100
		expect(latest.viewer?.state.scale).toBe(2)
		expect(latest.viewer?.state.zoomMode).toBe("fitWidth")

		room.width = 132
		act(() => {
			for (const callback of resized) callback([], {} as ResizeObserver)
		})
		expect(latest.viewer?.state.scale).toBe(1)

		act(() => {
			latest.viewer?.dispatch({ type: "zoom.fitPage" })
		})
		await settle()
		// min((132 - 32) / 100, (432 - 32) / 200)
		expect(latest.viewer?.state.scale).toBe(1)
		room.width = 1032
		act(() => {
			for (const callback of resized) callback([], {} as ResizeObserver)
		})
		expect(latest.viewer?.state.scale).toBe(2)
		expect(latest.viewer?.state.zoomMode).toBe("fitPage")

		act(() => {
			latest.viewer?.dispatch({ type: "zoom.in" })
		})
		expect(latest.viewer?.state.zoomMode).toBe("custom")
		expect(resized).toHaveLength(0)
	})

	it("goes to the first and last page", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)
		act(() => {
			latest.viewer?.dispatch({ type: "page.last" })
		})
		expect(scrolled.at(-1)).toBe(pageElement(3))
		act(() => {
			latest.viewer?.dispatch({ type: "page.first" })
		})
		expect(scrolled.at(-1)).toBe(pageElement(1))
	})
})

async function pastZoomDelay(): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, PDF_ZOOM_RENDER_DELAY_MS + 30)))
	await settle()
}

function zoomIn(times: number): void {
	act(() => {
		for (let step = 0; step < times; step++) latest.viewer?.dispatch({ type: "zoom.in" })
	})
}

describe("PdfPages loading and zooming", () => {
	it("reads only page 1 at open, sizes the unread pages from it, and reads a page once it nears the view", async () => {
		const pages = Array.from({ length: 50 }, () => fakePage([], [], 200))
		const { pdfjs, opened, document: pdf } = fakePdfJs(pages)
		const getPage = vi.spyOn(pdf, "getPage")

		await mount(pdfjs, opened)

		expect(new Set(getPage.mock.calls.map(([page]) => page))).toEqual(new Set([1]))
		// Page 1 at 150 %, turned with the view.
		expect(pageElement(30).style.width).toBe("150px")
		expect(pageElement(30).style.height).toBe("300px")

		await show(30)
		expect(getPage).toHaveBeenCalledWith(30)
		expect(pages[29]?.render).toHaveBeenCalledTimes(1)
		expect(new Set(getPage.mock.calls.map(([page]) => page))).toEqual(new Set([1, 30]))
	})

	it("reads the pages beside the view only once a page in it has painted", async () => {
		const pages = Array.from({ length: 6 }, () => fakePage([], [], 200))
		let paint: () => void = () => undefined

		pages[0]?.render.mockImplementation(() => ({
			promise: new Promise<void>(resolve => {
				paint = resolve
			}),
			cancel: vi.fn()
		}))

		const { pdfjs, opened, document: pdf } = fakePdfJs(pages)
		const getPage = vi.spyOn(pdf, "getPage")

		await mount(pdfjs, opened)
		await show(1)
		// Pages 2 and 3 in the render margin, inside the evict margin.
		fire("evict", 2, true)
		fire("render", 2, true, 0)
		fire("evict", 3, true)
		fire("render", 3, true, 0)
		await settle()

		expect(pages[0]?.render).toHaveBeenCalledTimes(1)
		expect(new Set(getPage.mock.calls.map(([page]) => page))).toEqual(new Set([1]))

		act(() => {
			paint()
		})
		await settle()

		expect(pages[1]?.render).toHaveBeenCalledTimes(1)
		expect(pages[2]?.render).toHaveBeenCalledTimes(1)
		expect(new Set(getPage.mock.calls.map(([page]) => page))).toEqual(new Set([1, 2, 3]))
	})

	it("renders a page scrolled into the view at once, while the first paint is still under way", async () => {
		const pages = [fakePage([]), fakePage([]), fakePage([])]

		for (const page of pages.slice(0, 2))
			page.render.mockImplementation(() => ({ promise: new Promise<void>(() => undefined), cancel: vi.fn() }))

		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)
		fire("evict", 2, true)
		fire("render", 2, true, 0)
		fire("evict", 3, true)
		fire("render", 3, true, 0)
		await settle()

		expect(pages[1]?.render).not.toHaveBeenCalled()

		await show(2)

		expect(pages[1]?.render).toHaveBeenCalledTimes(1)
		expect(pages[2]?.render).not.toHaveBeenCalled()
	})

	it("lets the pages beside the view render when the page in view fails to", async () => {
		const pages = [fakePage([]), fakePage([])]

		pages[0]?.render.mockImplementation(() => ({ promise: Promise.reject(new Error("broken page")), cancel: vi.fn() }))

		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		fire("evict", 2, true)
		fire("render", 2, true, 0)
		await show(1)

		expect(pages[1]?.render).toHaveBeenCalledTimes(1)
	})

	it("keeps the pages beside the view waiting when the page in view is scrolled away before it painted", async () => {
		const pages = [fakePage([]), fakePage([]), fakePage([])]

		pages[0]?.render.mockImplementation(() => {
			let reject: (reason: Error) => void = () => undefined
			const promise = new Promise<void>((_, no) => {
				reject = no
			})

			return {
				promise,
				cancel: vi.fn(() => {
					reject(new Error("cancelled"))
				})
			}
		})

		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)
		fire("evict", 3, true)
		fire("render", 3, true, 0)
		fire("evict", 1, false)
		await settle()

		expect(pages[2]?.render).not.toHaveBeenCalled()

		// The page that took its place paints: the waiting page follows.
		await show(2)

		expect(pages[2]?.render).toHaveBeenCalledTimes(1)
	})

	it("watches no page until page 1 gives the pages their size", async () => {
		const pages = Array.from({ length: 12 }, () => fakePage([], [], 200))
		const { pdfjs, opened, document: pdf } = fakePdfJs(pages)
		let release: () => void = () => undefined
		const held = new Promise<void>(resolve => {
			release = resolve
		})
		const getPage = pdf.getPage.bind(pdf)

		vi.spyOn(pdf, "getPage").mockImplementation(async page => {
			if (page === 1) await held

			return getPage(page)
		})

		await mount(pdfjs, opened)

		// Laid out at the default size, more pages would sit near the view and read (and render) for good.
		expect(observers.every(entry => entry.elements.size === 0)).toBe(true)

		release()
		await settle()

		expect(observer("render").elements.size).toBe(12)
		expect(pageElement(5).style.height).toBe("300px")
	})

	it("names the page taking the most of the view, not a page inside the observers' margin", async () => {
		const scroll = { top: 0 }
		const rect = (top: number, height: number): DOMRect =>
			({ left: 0, top, width: 400, height, right: 400, bottom: top + height, x: 0, y: top }) as DOMRect

		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
		vi.stubGlobal("cancelAnimationFrame", (frame: number) => {
			clearTimeout(frame)
		})
		// Pages stack 16 px apart below a 16 px gap in a 300 px tall view.
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			const page = Number((this as HTMLElement).dataset["page"] ?? 0)

			if (page === 0) return rect(0, 300)

			let top = 16 - scroll.top

			for (let previous = 1; previous < page; previous++) top += parseFloat(pageElement(previous).style.height) + 16

			return rect(top, parseFloat((this as HTMLElement).style.height))
		})

		const { pdfjs, opened } = fakePdfJs(Array.from({ length: 10 }, () => fakePage([])))

		await mount(pdfjs, opened)

		// 150 px pages: page 5 fills the view's top, page 6 its lower part; pages 1-4 sit above, pages 3 and 4
		// within the render margin, which reports them wholly intersecting.
		for (let page = 1; page <= 8; page++) fire("render", page, true, 1)

		scroll.top = 4 * 166
		host.firstElementChild?.dispatchEvent(new Event("scroll"))
		await settle()
		expect(latest.viewer?.state.page).toBe(5)

		scroll.top = 4 * 166 + 100
		host.firstElementChild?.dispatchEvent(new Event("scroll"))
		await settle()
		expect(latest.viewer?.state.page).toBe(6)
	})

	it("keeps a zoomed page's bitmap on screen, stretched, and renders the sharper one once the zoom steps pause", async () => {
		const drawImage = vi.fn()

		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)

		const pages = [fakePage(["a"])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)

		const canvas = pageElement(1).querySelector("canvas")

		expect(pages[0]?.render).toHaveBeenCalledTimes(1)
		expect(canvas?.className).toBe("painted")

		// A pinch's worth of steps: none restarts a render, and the old bitmap stays up at the new size.
		zoomIn(3)

		const scale = latest.viewer?.state.scale ?? 0

		expect(scale).toBeGreaterThan(1.5)
		expect(pageElement(1).dataset["rendered"]).toBe("false")
		expect(canvas?.className).toBe("painted")
		expect(pageElement(1).querySelector(".placeholder")).toBeNull()
		expect(canvas?.style.width).toBe(`${String(Math.floor(100 * scale))}px`)
		expect(canvas?.width).toBe(150)
		expect(pages[0]?.render).toHaveBeenCalledTimes(1)

		await pastZoomDelay()

		expect(pages[0]?.render).toHaveBeenCalledTimes(2)

		// Rendered offscreen, then copied over and released.
		const offscreen = pages[0]?.render.mock.calls[1]?.[0].canvas as HTMLCanvasElement

		expect(offscreen).not.toBe(canvas)
		expect(drawImage).toHaveBeenCalledWith(offscreen, 0, 0)
		expect(offscreen.width).toBe(0)
		expect(canvas?.width).toBe(Math.floor(100 * scale))
		expect(pageElement(1).dataset["rendered"]).toBe("true")
	})

	it("lays the text layer out again on a zoom or a turn instead of reading the page's text again", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage(["alpha ", "beta"])])

		await mount(pdfjs, opened)
		await show(1)
		expect(textLayers).toHaveLength(1)

		const spans = Array.from(pageElement(1).querySelectorAll(".text-layer span"))

		zoomIn(2)
		await pastZoomDelay()

		const scale = latest.viewer?.state.scale

		expect(textLayers).toHaveLength(1)
		expect(textLayers[0]?.updates.at(-1)?.scale).toBe(scale)
		// The same spans, so a selection and the find highlights survive.
		expect(Array.from(pageElement(1).querySelectorAll(".text-layer span"))).toEqual(spans)

		act(() => {
			latest.viewer?.dispatch({ type: "rotate.clockwise" })
		})
		await pastZoomDelay()
		expect(textLayers).toHaveLength(1)
		expect(textLayers[0]?.updates.at(-1)?.rotation).toBe(90)
	})

	it("ends each text layer in pdf.js's endOfContent block, which covers the layer and follows the selection", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage(["alpha ", "beta"])])

		await mount(pdfjs, opened)
		await show(1)

		const layer = pageElement(1).querySelector<HTMLElement>(".text-layer")
		const end = layer?.lastElementChild as HTMLElement
		const [first] = Array.from(layer?.querySelectorAll("span") ?? [])

		expect(end.className).toBe("endOfContent")

		layer?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
		expect(layer?.classList.contains("selecting")).toBe(true)

		// A drag that ends in the first span: the block moves right after it, so the gap past it selects nothing.
		const changes = vi.fn()

		document.addEventListener("selectionchange", changes)

		// happy-dom sends selectionchange itself, as a browser does.
		if (first !== undefined) document.getSelection()?.selectAllChildren(first)

		await settle()
		document.removeEventListener("selectionchange", changes)
		expect(changes).toHaveBeenCalledTimes(1)
		expect(layer?.classList.contains("selecting")).toBe(true)
		expect(end.previousSibling).toBe(first)
		expect(end.style.userSelect).toBe("text")

		document.dispatchEvent(new Event("pointerup"))
		expect(layer?.classList.contains("selecting")).toBe(false)
		expect(layer?.lastElementChild).toBe(end)
		expect(end.style.userSelect).toBe("")

		// Torn down with the layer.
		fire("evict", 1, false)
		await settle()
		expect(layer?.querySelector(".endOfContent")).toBeNull()
	})

	it("keeps each link's element, and the focus on it, across a zoom and a turn", async () => {
		const page = fakePage(
			[],
			[
				{ subtype: "Link", rect: [10, 10, 20, 20], url: "https://example.com/" },
				{ subtype: "Link", rect: [10, 30, 20, 40], dest: [{ page: 1 }, { name: "Fit" }] }
			]
		)

		page.getViewport.mockImplementation(({ scale, rotation = 0 }) => ({
			...viewport(scale, rotation),
			convertToViewportPoint: (x: number, y: number) => (rotation === 90 ? [y * scale, x * scale] : [x * scale, (100 - y) * scale])
		}))

		const { pdfjs, opened } = fakePdfJs([page])

		await mount(pdfjs, opened)
		await show(1)

		const links = Array.from(pageElement(1).querySelectorAll<HTMLElement>("a"))
		const lefts = (): string[] => links.map(link => link.style.left)

		expect(lefts()).toEqual(["15px", "15px"])

		for (const [index, link] of links.entries()) {
			link.focus()
			act(() => {
				latest.viewer?.dispatch({ type: "zoom.set", scale: index === 0 ? 2 : 3 })
			})
			await settle()

			expect(Array.from(pageElement(1).querySelectorAll("a"))).toEqual(links)
			expect(document.activeElement).toBe(link)
			expect(lefts()).toEqual(index === 0 ? ["20px", "20px"] : ["30px", "30px"])
		}

		act(() => {
			latest.viewer?.dispatch({ type: "rotate.clockwise" })
		})
		await settle()

		expect(document.activeElement).toBe(links[1])
		expect(lefts()).toEqual(["30px", "90px"])
	})

	describe("at another device pixel ratio", () => {
		const listeners = new Set<() => void>()

		beforeEach(() => {
			listeners.clear()
			vi.stubGlobal("devicePixelRatio", 1)
			vi.stubGlobal("matchMedia", () => ({
				matches: false,
				addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
				removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener)
			}))
		})

		afterEach(() => {
			vi.unstubAllGlobals()
		})

		function changeRatio(ratio: number): void {
			vi.stubGlobal("devicePixelRatio", ratio)
			act(() => {
				for (const listener of [...listeners]) listener()
			})
		}

		it("renders a page again once the changes pause, its bitmap on screen until then", async () => {
			const pages = [fakePage(["a"]), fakePage(["b"])]
			const { pdfjs, opened } = fakePdfJs(pages)

			await mount(pdfjs, opened)
			await show(1)
			await show(2)

			const canvas = pageElement(1).querySelector("canvas")

			expect(canvas?.width).toBe(150)
			// One listener for every page.
			expect(listeners.size).toBe(1)

			changeRatio(1.5)
			changeRatio(2)
			await settle()
			expect(pages[0]?.render).toHaveBeenCalledTimes(1)
			expect(canvas?.className).toBe("painted")
			expect(canvas?.width).toBe(150)

			await pastZoomDelay()
			expect(pages[0]?.render).toHaveBeenCalledTimes(2)
			expect(pages[0]?.render.mock.calls[1]?.[0].transform).toEqual([2, 0, 0, 2, 0, 0])
			expect(canvas?.width).toBe(300)
			expect(canvas?.style.width).toBe("150px")
			expect(pageElement(1).dataset["rendered"]).toBe("true")
		})

		it("follows a resize where no resolution query can be asked", async () => {
			vi.stubGlobal("matchMedia", undefined)

			const pages = [fakePage(["a"])]
			const { pdfjs, opened } = fakePdfJs(pages)

			await mount(pdfjs, opened)
			await show(1)
			vi.stubGlobal("devicePixelRatio", 2)
			act(() => {
				window.dispatchEvent(new Event("resize"))
			})
			await pastZoomDelay()

			expect(pageElement(1).querySelector("canvas")?.width).toBe(300)
		})

		it("leaves a page alone whose canvas the byte cap keeps at the ratio it has", async () => {
			const pages = [fakePage([], [], 200_000)]
			const { pdfjs, opened } = fakePdfJs(pages)

			await mount(pdfjs, opened)
			await show(1)
			expect(pages[0]?.render).toHaveBeenCalledTimes(1)

			changeRatio(2)
			await pastZoomDelay()

			expect(pages[0]?.render).toHaveBeenCalledTimes(1)
			expect(pageElement(1).dataset["rendered"]).toBe("true")
		})
	})
})

// A document the host swaps itself (the editor's revision after each change), with a page registry it may swap too.
function Revision({
	pdfjs,
	document: pdf,
	registerPage
}: {
	pdfjs: PdfJsDom
	document: PdfDomDocument
	registerPage?: (page: number, element: HTMLElement | null) => void
}) {
	const viewer = usePdfViewer(pdf)

	latest.viewer = viewer

	return (
		<PdfPages
			pdfjs={pdfjs}
			{...viewer.pages}
			registerPage={registerPage ?? viewer.pages.registerPage}
			pageLabel={(page, total) => `Page ${String(page)} of ${String(total)}`}
			classNames={{ textLayer: "text-layer", link: "link", canvas: painted => (painted ? "painted" : "blank") }}
			placeholder={<i className="placeholder" />}
		/>
	)
}

// The same document with some of its pages handed out as new objects.
function revised(pdf: PdfDomDocument, replaced: Record<number, FakePage>): PdfDomDocument {
	return { ...pdf, getPage: page => (page in replaced ? Promise.resolve(replaced[page] as FakePage) : pdf.getPage(page)) }
}

describe("PdfPages revisions", () => {
	it("releases a painted canvas on unmount, and keeps it while the page registry changes", async () => {
		const { pdfjs, document: pdf } = fakePdfJs([fakePage(["a"])])
		const root = createRoot(host)
		const first = vi.fn()
		const second = vi.fn()

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={pdf}
					registerPage={first}
				/>
			)
		})
		await settle()
		await show(1)

		const canvas = pageElement(1).querySelector("canvas")

		expect(pageElement(1).dataset["rendered"]).toBe("true")
		expect(canvas?.width).toBe(150)

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={pdf}
					registerPage={second}
				/>
			)
		})
		await settle()

		expect(second).toHaveBeenCalledWith(1, pageElement(1))
		expect(canvas?.width).toBe(150)
		expect(canvas?.height).toBe(150)

		act(() => {
			root.unmount()
		})

		expect(canvas?.width).toBe(0)
		expect(canvas?.height).toBe(0)
	})

	it("keeps the text layer of a page the new document hands out unchanged, and rebuilds a changed page's", async () => {
		const pages = [fakePage(["one"]), fakePage(["two"])]
		const { pdfjs, document: pdf } = fakePdfJs(pages)
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={pdf}
				/>
			)
		})
		await settle()
		await show(1)
		await show(2)

		const kept = Array.from(pageElement(1).querySelectorAll(".text-layer span"))

		expect(kept.map(span => span.textContent)).toEqual(["one"])
		expect(textLayers).toHaveLength(2)

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={revised(pdf, { 2: fakePage(["edited"]) })}
				/>
			)
		})
		await settle()

		expect(Array.from(pageElement(1).querySelectorAll(".text-layer span"))).toEqual(kept)
		expect(kept.every(span => span.isConnected)).toBe(true)
		expect(textLayers).toHaveLength(3)
		expect(pageElement(2).querySelector(".text-layer")?.textContent).toBe("edited")
	})

	it("keeps the find bar's matches, current match and view across a revision, reading only the changed page again", async () => {
		const reads = vi.fn()
		const counted = (text: readonly string[]): FakePage => ({
			...fakePage(text),
			getTextContent: () => {
				reads(text)

				return Promise.resolve({ items: textItems(text) })
			}
		})
		const { pdfjs, document: pdf } = fakePdfJs([counted(["beta"]), counted(["alpha"]), counted(["beta"])])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={pdf}
				/>
			)
		})
		await settle()
		await show(1)
		await show(2)
		await show(3)
		act(() => {
			latest.viewer?.dispatch({ type: "find.open" })
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()
		act(() => {
			latest.viewer?.dispatch({ type: "find.next" })
		})
		await settle()

		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 2, active: 1 })
		expect(reads).toHaveBeenCalledTimes(3)

		const shown = scrolled.length
		const edited = counted(["beta beta"])
		const next: PdfDomDocument = { ...revised(pdf, { 2: edited }), revises: other => other === pdf }

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={next}
				/>
			)
		})

		// The old matches stay until the search on the revision completes.
		expect(latest.viewer?.state.find).toMatchObject({ count: 2, active: 1 })

		await settle()

		// Still the match on page 3, now the fourth.
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 4, active: 3 })
		expect(reads).toHaveBeenCalledTimes(4)
		expect(reads).toHaveBeenLastCalledWith(["beta beta"])
		expect(scrolled.length).toBe(shown)

		// Another document is searched afresh.
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={revised(pdf, {})}
				/>
			)
		})
		await settle()

		expect(reads).toHaveBeenCalledTimes(7)
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 2 })
	})

	it("reads the size of a page with no view again from a new document that turned, removed or moved it", async () => {
		// Page 3 is twice as tall as the rest.
		const pages = [fakePage(["one"]), fakePage(["two"]), fakePage(["three"], [], 200)]
		const { pdfjs, document: pdf } = fakePdfJs(pages)
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={pdf}
				/>
			)
		})
		await settle()
		await show(1)
		await show(2)
		await show(3)
		fire("evict", 2, false)
		fire("evict", 3, false)
		await settle()

		expect(pageElement(2).childElementCount).toBe(0)
		expect(pageElement(2).style.height).toBe("150px")
		expect(pageElement(3).style.height).toBe("300px")

		// Page 2 turned by its own /Rotate while it has no view.
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={revised(pdf, { 2: fakePage(["two"], [], 200, 90) })}
				/>
			)
		})
		await settle()

		expect(pageElement(2).style.width).toBe("300px")
		expect(pageElement(2).style.height).toBe("150px")
		expect(pageElement(3).style.height).toBe("300px")

		// Page 2 removed: the tall page moves up into its slot, and the slot it left goes.
		const removed: PdfDomDocument = { ...pdf, numPages: 2, getPage: n => Promise.resolve(pages[n === 2 ? 2 : 0] as FakePage) }

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={removed}
				/>
			)
		})
		await settle()

		expect(pageElement(2).style.width).toBe("150px")
		expect(pageElement(2).style.height).toBe("300px")
		expect(host.querySelector('[data-page="3"]')).toBeNull()
	})

	it("reads the links of a page it keeps again once the page order changed, and only then", async () => {
		const target = (page: number): unknown[] => [{ subtype: "Link", rect: [0, 0, 10, 10], dest: [{ page }, { name: "Fit" }] }]
		const contents = fakePage(["contents"], target(4))
		const { pdfjs, document: pdf } = fakePdfJs([contents, fakePage([]), fakePage([]), fakePage([])])
		const root = createRoot(host)
		const label = (): string | null | undefined => pageElement(1).querySelector("a")?.getAttribute("aria-label")
		const render = async (document: PdfDomDocument): Promise<void> => {
			act(() => {
				root.render(
					<Revision
						pdfjs={pdfjs}
						document={document}
					/>
				)
			})
			await settle()
		}

		roots.push(root)
		await render({ ...pdf, pageOrder: 0 })
		await show(1)
		expect(label()).toBe("Page 4 of 4")

		// An edit elsewhere asks for nothing.
		await render({ ...pdf, pageOrder: 0 })
		expect(contents.getAnnotations).toHaveBeenCalledTimes(1)

		// A page before the target is removed: the old links stay until the new ones are there.
		const removed = Promise.withResolvers<unknown[]>()

		contents.getAnnotations.mockReturnValueOnce(removed.promise)
		await render({ ...pdf, numPages: 3, pageOrder: 1 })
		expect(contents.getAnnotations).toHaveBeenCalledTimes(2)
		expect(pageElement(1).querySelectorAll("a")).toHaveLength(1)

		// Two are inserted before that answer: it is too late.
		contents.getAnnotations.mockResolvedValue(target(5))
		await render({ ...pdf, numPages: 5, getPage: n => pdf.getPage(Math.min(n, 4)), pageOrder: 2 })
		expect(label()).toBe("Page 5 of 5")
		removed.resolve(target(3))
		await settle()
		expect(label()).toBe("Page 5 of 5")

		// The page's view gone and back: what it read is kept, until the order changes meanwhile.
		fire("evict", 1, false)
		await settle()
		await show(1)
		expect(contents.getAnnotations).toHaveBeenCalledTimes(3)
		fire("evict", 1, false)
		await settle()
		contents.getAnnotations.mockResolvedValue(target(2))
		await render({ ...pdf, pageOrder: 3 })
		await show(1)
		expect(label()).toBe("Page 2 of 4")

		// The target is removed, and its link with it.
		contents.getAnnotations.mockResolvedValue([])
		await render({ ...pdf, numPages: 3, pageOrder: 4 })
		expect(pageElement(1).querySelector("a")).toBeNull()
	})

	it("renders an edited page at once, while a zoom still waits for its steps to pause", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

		try {
			const flush = async (ms = 0): Promise<void> => {
				for (let k = 0; k < 6; k++)
					await act(async () => {
						await vi.advanceTimersByTimeAsync(k === 0 ? ms : 0)
					})
			}
			const { pdfjs, document: pdf } = fakePdfJs([fakePage(["a"])])
			const root = createRoot(host)

			roots.push(root)
			act(() => {
				root.render(
					<Revision
						pdfjs={pdfjs}
						document={pdf}
					/>
				)
			})
			await flush()
			fire("evict", 1, true)
			fire("show", 1, true)
			fire("render", 1, true)
			await flush()
			expect(pageElement(1).dataset["rendered"]).toBe("true")

			const edited = fakePage(["a"])

			act(() => {
				root.render(
					<Revision
						pdfjs={pdfjs}
						document={revised(pdf, { 1: edited })}
					/>
				)
			})
			await flush()

			expect(edited.render).toHaveBeenCalledTimes(1)
			expect(pageElement(1).dataset["rendered"]).toBe("true")

			zoomIn(1)
			await flush()
			expect(edited.render).toHaveBeenCalledTimes(1)

			await flush(PDF_ZOOM_RENDER_DELAY_MS)
			expect(edited.render).toHaveBeenCalledTimes(2)
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("usePdfDocument", () => {
	it("asks for the password on the same task until it opens, and destroys the task on unmount", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)

		act(() => {
			root.render(<Harness pdfjs={pdfjs} />)
		})

		const task = opened[0]
		const update = vi.fn()
		const onPassword = task?.onPassword as (update: (password: string) => void, reason: number) => void

		act(() => {
			onPassword(update, 1)
		})
		expect(latest.document?.state).toEqual({ status: "password", reason: "required" })

		act(() => {
			latest.document?.password("wrong")
		})
		expect(update).toHaveBeenCalledWith("wrong")
		expect(latest.document?.state.status).toBe("loading")

		act(() => {
			onPassword(update, 2)
		})
		expect(latest.document?.state).toEqual({ status: "password", reason: "incorrect" })

		act(() => {
			latest.document?.password("right")
		})
		task?.resolve()
		await settle()

		expect(latest.document?.state.status).toBe("ready")
		expect(opened).toHaveLength(1)

		act(() => {
			root.unmount()
		})
		expect(task?.destroy).toHaveBeenCalledTimes(1)
	})

	it("hands on the accepted password through one function for its life, so an effect handing it on never runs again", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(<Harness pdfjs={pdfjs} />)
		})

		const first = latest.document?.acceptedPassword
		const onPassword = opened[0]?.onPassword as (update: (password: string) => void, reason: number) => void

		act(() => {
			onPassword(vi.fn(), 1)
		})
		act(() => {
			latest.document?.password("right")
		})
		opened[0]?.resolve()
		await settle()

		expect(latest.document?.state.status).toBe("ready")
		expect(latest.document?.acceptedPassword).toBe(first)
		expect(first?.()).toBe("right")
	})
})

describe("usePdfDocument reopen", () => {
	it("opens the same source again behind the shown document, answers its password, and drops the old task once swapped", async () => {
		const { pdfjs: base, opened } = fakePdfJs([fakePage([])])
		const updates: ReturnType<typeof vi.fn>[] = []
		// A distinct document per task, as pdf.js gives.
		const pdfjs: PdfJsDom = {
			...base,
			getDocument(params) {
				const task = base.getDocument(params)

				Reflect.set(
					task,
					"promise",
					task.promise.then(document => ({ ...document }))
				)

				return task
			}
		}
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(<Harness pdfjs={pdfjs} />)
		})

		const ask = (index: number, reason: number): void => {
			const update = vi.fn()

			updates.push(update)
			act(() => {
				;(opened[index]?.onPassword as (update: (password: string) => void, reason: number) => void)(update, reason)
			})
		}

		ask(0, 1)
		act(() => {
			latest.document?.password("secret")
		})
		opened[0]?.resolve()
		await settle()

		const first = latest.document?.state

		expect(first?.status).toBe("ready")

		act(() => {
			latest.document?.reopen()
		})
		await settle()
		expect(opened).toHaveLength(2)
		// Still the first document while the second opens.
		expect(latest.document?.state).toBe(first)
		expect(opened[0]?.destroy).not.toHaveBeenCalled()

		ask(1, 1)
		expect(updates[1]).toHaveBeenCalledWith("secret")
		expect(latest.document?.state).toBe(first)

		opened[1]?.resolve()
		await settle()

		expect(latest.document?.state.status).toBe("ready")
		expect(latest.document?.state).not.toBe(first)
		expect(opened[0]?.destroy).toHaveBeenCalledTimes(1)
		expect(opened[1]?.destroy).not.toHaveBeenCalled()
	})

	interface Reopenable {
		readonly pdfjs: PdfJsDom
		readonly opened: Opened[]
		// The pages asked of each task's document.
		readonly asked: number[][]
		readonly fail: ((error: Error) => void)[]
	}

	// A distinct document per task, as pdf.js gives, whose page reads are listed; `fail` rejects a task.
	function reopenable(pages: readonly FakePage[]): Reopenable {
		const { pdfjs: base, opened } = fakePdfJs(pages)
		const asked: number[][] = []
		const fail: ((error: Error) => void)[] = []

		return {
			opened,
			asked,
			fail,
			pdfjs: {
				...base,
				getDocument(params) {
					const task = base.getDocument(params)
					const reads: number[] = []
					const failed = Promise.withResolvers<never>()

					asked.push(reads)
					fail.push(failed.reject)
					Reflect.set(
						task,
						"promise",
						Promise.race([
							task.promise.then(document => ({
								...document,
								getPage: (page: number) => {
									reads.push(page)

									return document.getPage(page)
								}
							})),
							failed.promise
						])
					)

					return task
				}
			}
		}
	}

	async function reopen(): Promise<void> {
		act(() => {
			latest.document?.reopen()
		})
		await settle()
	}

	it("reads only the pages shown again: the same file's other pages keep the size they had", async () => {
		const { pdfjs, opened, asked } = reopenable([fakePage([]), fakePage([]), fakePage([], [], 200), fakePage([])])

		await mount(pdfjs, opened)
		await show(1)
		await show(2)
		await show(3)
		fire("evict", 2, false)
		fire("evict", 3, false)
		await settle()

		for (const generation of [1, 2]) {
			await reopen()
			opened[generation]?.resolve()
			await settle()

			expect(opened[generation - 1]?.destroy).toHaveBeenCalledTimes(1)
			expect(new Set(asked[generation])).toEqual(new Set([1]))
			expect(pageElement(2).style.height).toBe("150px")
			expect(pageElement(3).style.height).toBe("300px")
		}
	})

	it("keeps the shown document when the new one cannot be opened, and can reopen it later", async () => {
		const { pdfjs, opened, fail } = reopenable([fakePage([])])

		await mount(pdfjs, opened)

		const first = latest.document?.state

		await reopen()
		fail[1]?.(new Error("unreachable"))
		await settle()
		expect(latest.document?.state).toBe(first)
		expect(opened[0]?.destroy).not.toHaveBeenCalled()
		expect(opened[1]?.destroy).toHaveBeenCalledTimes(1)

		await reopen()
		expect(opened).toHaveLength(3)
		expect(latest.document?.state).toBe(first)
		expect(opened[0]?.destroy).not.toHaveBeenCalled()
		opened[2]?.resolve()
		await settle()
		expect(latest.document?.state.status).toBe("ready")
		expect(latest.document?.state).not.toBe(first)
		expect(opened[0]?.destroy).toHaveBeenCalledTimes(1)
		expect(opened[2]?.destroy).not.toHaveBeenCalled()
	})

	it("keeps the shown document when the new one asks for a password the accepted one does not answer", async () => {
		const { pdfjs, opened } = reopenable([fakePage([])])

		await mount(pdfjs, opened)

		const first = latest.document?.state

		await reopen()
		act(() => {
			;(opened[1]?.onPassword as (update: (password: string) => void, reason: number) => void)(vi.fn(), 2)
		})
		await settle()
		expect(latest.document?.state).toBe(first)
		expect(opened[0]?.destroy).not.toHaveBeenCalled()
		expect(opened[1]?.destroy).toHaveBeenCalledTimes(1)
	})

	it("closes the document put back after a failed reopen on unmount and on release", async () => {
		for (const close of [() => roots.pop()?.unmount(), () => latest.document?.release()]) {
			const { pdfjs, opened, fail } = reopenable([fakePage([])])

			await mount(pdfjs, opened)
			await reopen()
			fail[1]?.(new Error("unreachable"))
			await settle()
			expect(opened[0]?.destroy).not.toHaveBeenCalled()
			act(() => {
				close()
			})
			expect(opened[0]?.destroy).toHaveBeenCalledTimes(1)
			host.remove()
			host = document.createElement("div")
			document.body.append(host)
		}
	})

	it("closes both documents when released while the new one opens", async () => {
		const { pdfjs, opened, fail } = reopenable([fakePage([])])

		await mount(pdfjs, opened)

		const first = latest.document?.state

		await reopen()
		act(() => {
			latest.document?.release()
		})
		fail[1]?.(new Error("closed"))
		await settle()
		expect(opened.map(task => task.destroy.mock.calls.length)).toEqual([1, 1])
		expect(latest.document?.state).toBe(first)
	})

	it("reports the reads the put back document failed, during the reopen and after it", async () => {
		const failing = {
			kind: "ranges",
			length: 100,
			read: () => Promise.reject(new Error("offline"))
		} as const

		function Ranged({ pdfjs }: { pdfjs: PdfJsDom }) {
			latest.document = usePdfDocument(pdfjs, failing, OPTIONS)

			return null
		}

		const readOf = async (task: Opened | undefined): Promise<void> => {
			;(Reflect.get(task?.params as object, "range") as { requestDataRange(begin: number, end: number): void }).requestDataRange(
				0,
				10
			)
			await settle()
		}

		for (const during of [true, false]) {
			const { pdfjs, opened, fail } = reopenable([fakePage([])])
			const root = createRoot(host)

			act(() => {
				root.render(<Ranged pdfjs={pdfjs} />)
			})
			opened[0]?.resolve()
			await settle()

			const first = latest.document?.state

			expect(first?.status).toBe("ready")
			await reopen()

			// The document shown is about to be replaced: nothing to say yet.
			if (during) await readOf(opened[0])

			expect(latest.document?.state).toBe(first)
			fail[1]?.(new Error("unreachable"))
			await settle()

			if (!during) {
				expect(latest.document?.state).toBe(first)
				await readOf(opened[0])
			}

			expect(latest.document?.state).toEqual({ status: "error", kind: "transportFailed" })
			act(() => {
				root.unmount()
			})
			expect(opened[0]?.destroy).toHaveBeenCalledTimes(1)
		}
	})
})

describe("usePdfDocument resident", () => {
	const READ = (_offset: number, length: number): Promise<Uint8Array> => Promise.resolve(new Uint8Array(length))
	const RANGED = { kind: "ranges", length: 100, read: READ } as const

	// Reads answered only when the test says so.
	const held: (() => void)[] = []
	const HELD = {
		kind: "ranges",
		length: 100,
		read: (_offset: number, length: number) =>
			new Promise<Uint8Array>(resolve => {
				held.push(() => {
					resolve(new Uint8Array(length))
				})
			})
	} as const

	function Ranged({
		pdfjs,
		residentLimit,
		source = RANGED
	}: {
		pdfjs: PdfJsDom
		residentLimit?: number
		source?: typeof RANGED | typeof HELD
	}) {
		latest.document = usePdfDocument(pdfjs, source, {
			worker: { kind: "script", src: "/worker.mjs" },
			...(residentLimit === undefined ? {} : { residentLimit })
		})

		return null
	}

	function transportOf(opened: Opened[]): { requestDataRange(begin: number, end: number): void } {
		return Reflect.get(opened.at(-1)?.params as object, "range") as { requestDataRange(begin: number, end: number): void }
	}

	async function idle(ms: number): Promise<void> {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ms)
		})
	}

	async function read(opened: Opened[], begin: number, end: number): Promise<void> {
		transportOf(opened).requestDataRange(begin, end)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0)
		})
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("says so once more than the limit is held and nothing was read for a moment", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Ranged
					pdfjs={pdfjs}
					residentLimit={40}
				/>
			)
		})
		opened[0]?.resolve()
		await read(opened, 0, 30)
		expect(latest.document?.state.status).toBe("ready")

		await act(async () => {
			await vi.advanceTimersByTimeAsync(RESIDENT_IDLE_MS)
		})
		expect(latest.document?.resident).toBe(false)

		await read(opened, 30, 60)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(RESIDENT_IDLE_MS - 1)
		})
		// A read in the meantime starts the wait again.
		await read(opened, 60, 70)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(RESIDENT_IDLE_MS - 1)
		})
		expect(latest.document?.resident).toBe(false)

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1)
		})
		expect(latest.document?.resident).toBe(true)
	})

	it("waits while a read is pending, however long it takes", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)

		held.length = 0
		roots.push(root)
		act(() => {
			root.render(
				<Ranged
					pdfjs={pdfjs}
					residentLimit={40}
					source={HELD}
				/>
			)
		})
		opened[0]?.resolve()
		transportOf(opened).requestDataRange(0, 50)
		held.shift()?.()
		await idle(0)
		// A slow read starts before the idle wait ends and is still pending long after it.
		await idle(RESIDENT_IDLE_MS - 1)
		transportOf(opened).requestDataRange(50, 60)
		await idle(RESIDENT_IDLE_MS * 3)
		expect(latest.document?.resident).toBe(false)

		held.shift()?.()
		await idle(RESIDENT_IDLE_MS - 1)
		expect(latest.document?.resident).toBe(false)
		await idle(1)
		expect(latest.document?.resident).toBe(true)
	})

	it("counts only what a reopened document read after its first reads settled", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Ranged
					pdfjs={pdfjs}
					residentLimit={40}
				/>
			)
		})
		opened[0]?.resolve()
		await read(opened, 0, 50)
		await idle(RESIDENT_IDLE_MS)
		expect(latest.document?.resident).toBe(true)

		act(() => {
			latest.document?.reopen()
		})
		await idle(0)
		expect(opened).toHaveLength(2)
		opened[1]?.resolve()
		await idle(0)

		// The view's working set is over the limit by itself: another reopen would read it all again.
		await read(opened, 0, 50)
		await idle(RESIDENT_IDLE_MS * 2)
		expect(latest.document?.resident).toBe(false)

		await read(opened, 50, 90)
		await idle(RESIDENT_IDLE_MS)
		expect(latest.document?.resident).toBe(false)

		await read(opened, 90, 91)
		await idle(RESIDENT_IDLE_MS)
		expect(latest.document?.resident).toBe(true)
	})

	it("never says so without a limit", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(<Ranged pdfjs={pdfjs} />)
		})
		opened[0]?.resolve()
		await read(opened, 0, 100)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(RESIDENT_IDLE_MS)
		})
		expect(latest.document?.state.status).toBe("ready")
		expect(latest.document?.resident).toBe(false)
	})
})

describe("usePdfDocument sources", () => {
	function Rebuilt({ pdfjs, bytes }: { pdfjs: PdfJsDom; bytes: Uint8Array }) {
		latest.document = usePdfDocument(pdfjs, { kind: "bytes", bytes }, { worker: { kind: "script", src: "/worker.mjs" } })

		return null
	}

	it("keeps the document open when the host passes an equal source and options again, and opens a new one", () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([])])
		const root = createRoot(host)
		const bytes = new Uint8Array([1])

		roots.push(root)
		act(() => {
			root.render(
				<Rebuilt
					pdfjs={pdfjs}
					bytes={bytes}
				/>
			)
		})
		act(() => {
			root.render(
				<Rebuilt
					pdfjs={pdfjs}
					bytes={bytes}
				/>
			)
		})
		expect(opened).toHaveLength(1)

		act(() => {
			root.render(
				<Rebuilt
					pdfjs={pdfjs}
					bytes={new Uint8Array([2])}
				/>
			)
		})
		expect(opened).toHaveLength(2)
		expect(opened[0]?.destroy).toHaveBeenCalledTimes(1)
		expect(latest.document?.state.status).toBe("loading")
	})
})

describe("find", () => {
	// Some tests here speed up the clock; it must not outlive a failed assertion.
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("paints the matches into the text layer and moves the current one", async () => {
		const pages = [fakePage(["alpha ", "beta"]), fakePage(["beta gamma"])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)
		await show(1)
		await show(2)

		act(() => {
			latest.viewer?.dispatch({ type: "find.open" })
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()

		expect(latest.viewer?.state.find).toMatchObject({ open: true, query: "beta", done: true, count: 2, active: 0 })

		const selected = (): string[] =>
			Array.from(
				host.querySelectorAll(".highlight.selected"),
				element => element.closest("[data-page]")?.getAttribute("data-page") ?? ""
			)

		expect(host.querySelectorAll(".highlight")).toHaveLength(2)
		expect(selected()).toEqual(["1"])
		expect(scrolled.at(-1)?.className).toContain("selected")

		act(() => {
			latest.viewer?.dispatch({ type: "find.next" })
		})
		await settle()
		expect(selected()).toEqual(["2"])

		act(() => {
			latest.viewer?.dispatch({ type: "find.close" })
		})
		await settle()
		expect(host.querySelectorAll(".highlight")).toHaveLength(0)
		expect(pageElement(1).querySelector(".text-layer")?.textContent).toBe("alpha beta")
	})

	it("shows the matches found so far while later pages are still read, keeping the current one", async () => {
		const third = Promise.withResolvers<{ items: unknown[] }>()
		const pages = [fakePage(["beta"]), fakePage(["beta"]), { ...fakePage(["beta"]), getTextContent: () => third.promise }]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)

		// Every slice is used up at once, and the hand-overs are far enough apart.
		let now = 0

		vi.spyOn(performance, "now").mockImplementation(() => (now += 1000))

		act(() => {
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()

		expect(latest.viewer?.state.find).toMatchObject({ query: "beta", done: false, count: 2, active: 0 })

		act(() => {
			latest.viewer?.dispatch({ type: "find.next" })
		})
		await settle()
		third.resolve({ items: [{ str: "beta", hasEOL: false }] })
		await settle()

		expect(latest.viewer?.state.find).toMatchObject({ query: "beta", done: true, count: 3, active: 1 })
	})

	it("stops a step at the last match found while the search runs, and wraps once it is complete", async () => {
		const third = Promise.withResolvers<{ items: unknown[] }>()
		const pages = [fakePage(["beta"]), fakePage(["beta"]), { ...fakePage(["beta"]), getTextContent: () => third.promise }]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)

		let now = 0

		vi.spyOn(performance, "now").mockImplementation(() => (now += 1000))

		const step = async (type: "find.next" | "find.previous"): Promise<void> => {
			act(() => {
				latest.viewer?.dispatch({ type })
			})
			await settle()
		}

		act(() => {
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: 0 })

		await step("find.next")
		await step("find.next")
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: 1 })
		await step("find.previous")
		await step("find.previous")
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: 0 })

		third.resolve({ items: [{ str: "beta", hasEOL: false }] })
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 3, active: 0 })

		await step("find.previous")
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 3, active: 2 })
		await step("find.next")
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 3, active: 0 })
	})

	it("holds back a revision's partial results while its search runs again, then keeps the current match where it is", async () => {
		const third = Promise.withResolvers<{ items: unknown[] }>()
		const { pdfjs, document: pdf } = fakePdfJs([
			fakePage(["beta"]),
			fakePage(["beta"]),
			{ ...fakePage(["beta"]), getTextContent: () => third.promise }
		])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={pdf}
				/>
			)
		})
		await settle()

		// Every slice is used up at once, and the hand-overs are far enough apart.
		let now = 0

		vi.spyOn(performance, "now").mockImplementation(() => (now += 1000))

		act(() => {
			latest.viewer?.dispatch({ type: "find.open" })
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()
		act(() => {
			latest.viewer?.dispatch({ type: "find.next" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: 1 })

		// The edit removes the match on page 1 while page 3 is still being read.
		const next: PdfDomDocument = { ...revised(pdf, { 1: fakePage(["gamma"]) }), revises: other => other === pdf }

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={next}
				/>
			)
		})
		await settle()

		// The search run again from page 1 has fewer matches so far: the old ones and the current one stay meanwhile.
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: 1 })

		third.resolve({ items: [{ str: "beta", hasEOL: false }] })
		await settle()

		// Still the match on page 2, now the first.
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 2, active: 0 })
	})

	it("steps Previous to the last match found when every one so far is before the page searched from", async () => {
		const scroll = stubLayout(400, 300)
		const fourth = Promise.withResolvers<{ items: unknown[] }>()
		const pages = [
			fakePage(["beta"], [], 200),
			fakePage(["beta"], [], 200),
			fakePage(["none"], [], 200),
			{ ...fakePage(["beta"], [], 200), getTextContent: () => fourth.promise }
		]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement

		scroll.top = 632
		scroller.dispatchEvent(new Event("scroll"))
		await settle()
		expect(latest.viewer?.state.page).toBe(3)

		let now = 0

		vi.spyOn(performance, "now").mockImplementation(() => (now += 1000))

		act(() => {
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: -1 })

		act(() => {
			latest.viewer?.dispatch({ type: "find.previous" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: 1 })
	})

	it("keeps Next from jumping back while every match so far is before the page searched from", async () => {
		const scroll = stubLayout(400, 300)
		const fourth = Promise.withResolvers<{ items: unknown[] }>()
		const pages = [
			fakePage(["beta"], [], 200),
			fakePage(["beta"], [], 200),
			fakePage(["none"], [], 200),
			{ ...fakePage(["beta"], [], 200), getTextContent: () => fourth.promise }
		]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement

		scroll.top = 632
		scroller.dispatchEvent(new Event("scroll"))
		await settle()
		expect(latest.viewer?.state.page).toBe(3)

		let now = 0

		vi.spyOn(performance, "now").mockImplementation(() => (now += 1000))

		act(() => {
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: -1 })

		act(() => {
			latest.viewer?.dispatch({ type: "find.next" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: false, count: 2, active: -1 })

		fourth.resolve({ items: [{ str: "beta", hasEOL: false }] })
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 3, active: 2 })
	})

	it("searches a new document afresh, from its first match on", async () => {
		const { pdfjs, document: before } = fakePdfJs([fakePage(["beta"]), fakePage(["beta"]), fakePage(["beta"])])
		const { document: after } = fakePdfJs([fakePage(["beta"])])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={before}
				/>
			)
		})
		await settle()

		act(() => {
			latest.viewer?.dispatch({ type: "find.query", query: "beta" })
		})
		await settle()
		act(() => {
			latest.viewer?.dispatch({ type: "find.next" })
			latest.viewer?.dispatch({ type: "find.next" })
		})
		await settle()
		expect(latest.viewer?.state.find).toMatchObject({ done: true, count: 3, active: 2 })

		act(() => {
			root.render(
				<Revision
					pdfjs={pdfjs}
					document={after}
				/>
			)
		})
		await settle()

		expect(latest.viewer?.state.find).toMatchObject({ open: true, query: "beta", done: true, count: 1, active: 0 })
		expect(latest.viewer?.pages.find.active).toBe(0)
	})

	it("brings the page of a match into view when its text is not shown yet", async () => {
		const pages = [fakePage(["nothing"]), fakePage(["filler"]), fakePage(["needle"])]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)

		act(() => {
			latest.viewer?.dispatch({ type: "find.query", query: "needle" })
		})
		await settle()

		expect(scrolled).toEqual([pageElement(3)])

		await show(3)
		expect(scrolled.at(-1)?.textContent).toBe("needle")
	})
})

describe("paintMatches", () => {
	it("marks a match over several spans begin, middle and end, and puts the text back", () => {
		const divs = ["ab", "cd", "ef"].map(text => {
			const span = document.createElement("span")

			span.textContent = text

			return span
		})
		const strs = ["ab", "cd", "ef"]
		const painted = paintMatches(divs, strs, Int32Array.from([1, 0, 1, 2, 1]), 0, 1, 0)

		expect(divs.map(div => div.innerHTML)).toEqual([
			'a<span class="highlight begin selected appended">b</span>',
			'<span class="highlight middle selected appended">cd</span>',
			'<span class="highlight end selected appended">e</span>f'
		])
		expect(painted.selected?.textContent).toBe("b")

		painted.restore()
		expect(divs.map(div => div.innerHTML)).toEqual(strs)
	})

	it("paints two matches in one span", () => {
		const div = document.createElement("span")

		div.textContent = "xaxax"

		paintMatches([div], ["xaxax"], Int32Array.from([1, 0, 1, 0, 2, 1, 0, 3, 0, 4]), 0, 2, 1)

		expect(div.innerHTML).toBe('x<span class="highlight appended">a</span>x<span class="highlight selected appended">a</span>x')
	})
})

// A laid-out column for the hooks that measure it: the scroller is `width` × `height` at (0, 0); pages stack 16 px
// apart below a 16 px gap at their styled size, centred across, moved by the scroller's own scroll position.
function stubLayout(width: number, height: number): { top: number; left: number } {
	const scroll = { top: 0, left: 0 }
	const isScroller = (element: Element): boolean => element === host.firstElementChild
	const rect = (left: number, top: number, w: number, h: number): DOMRect =>
		({ left, top, width: w, height: h, right: left + w, bottom: top + h, x: left, y: top }) as DOMRect

	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
	vi.stubGlobal("cancelAnimationFrame", (frame: number) => {
		clearTimeout(frame)
	})
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width)
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height)
	vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
		return isScroller(this) ? scroll.top : 0
	})
	vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
		if (isScroller(this)) scroll.top = Math.max(0, value)
	})
	vi.spyOn(Element.prototype, "scrollLeft", "get").mockImplementation(function (this: Element) {
		return isScroller(this) ? scroll.left : 0
	})
	vi.spyOn(Element.prototype, "scrollLeft", "set").mockImplementation(function (this: Element, value: number) {
		if (isScroller(this)) scroll.left = Math.max(0, value)
	})
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		if (isScroller(this)) return rect(0, 0, width, height)

		const page = Number((this as HTMLElement).dataset["page"] ?? 0)
		let top = 16 - scroll.top

		for (let previous = 1; previous < page; previous++) top += parseFloat(pageElement(previous).style.height) + 16

		if (page === 0) return rect(0, 0, 0, 0)

		const w = parseFloat((this as HTMLElement).style.width)

		return rect(Math.max(0, (width - w) / 2) - scroll.left, top, w, parseFloat((this as HTMLElement).style.height))
	})

	return scroll
}

// The page under a point of the view, and how far down it the point lies.
function pointAt(viewY: number): { page: number; fy: number } {
	for (let page = 1; ; page++) {
		const box = pageElement(page).getBoundingClientRect()

		if (box.bottom > viewY || host.querySelector(`[data-page="${String(page + 1)}"]`) === null) {
			return { page, fy: (viewY - box.top) / box.height }
		}
	}
}

describe("usePdfViewer zoom anchor", () => {
	it("keeps the view's centre on a button zoom and the pointer's point on a Ctrl+wheel zoom", async () => {
		const scroll = stubLayout(400, 300)
		const { pdfjs, opened } = fakePdfJs([fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200)])

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement

		// Mid-way down page 2 (300 px tall at 100 %).
		scroll.top = 400

		const centre = pointAt(150)

		act(() => {
			latest.viewer?.dispatch({ type: "zoom.in" })
		})
		expect(latest.viewer?.state.zoom).toBe(125)
		expect(pointAt(150).page).toBe(centre.page)
		expect(pointAt(150).fy).toBeCloseTo(centre.fy, 6)

		const pointer = pointAt(40)
		const wheel = new WheelEvent("wheel", { deltaY: -100, cancelable: true })

		// happy-dom drops a WheelEvent's modifier keys and position from its init.
		Object.defineProperty(wheel, "ctrlKey", { value: true })
		Object.defineProperty(wheel, "clientX", { value: 200 })
		Object.defineProperty(wheel, "clientY", { value: 40 })
		act(() => {
			scroller.dispatchEvent(wheel)
		})
		expect(latest.viewer?.state.zoom).toBe(138)
		expect(pointAt(40).page).toBe(pointer.page)
		expect(pointAt(40).fy).toBeCloseTo(pointer.fy, 6)

		const before = pointAt(150)

		act(() => {
			latest.viewer?.dispatch({ type: "zoom.set", scale: 3 })
		})
		expect(pointAt(150).fy).toBeCloseTo(before.fy, 6)
		expect(scrolled).toHaveLength(0)
	})
})

describe("usePdfViewer opening zoom", () => {
	it("opens a portrait page fitted to a narrow view's width, shown as a custom percent", async () => {
		stubLayout(132, 600)

		const { pdfjs, opened } = fakePdfJs([fakePage([], [], 200)])

		await mount(pdfjs, opened)
		// (132 - 32) / 100
		expect(latest.viewer?.state.scale).toBe(1)
		expect(latest.viewer?.state.zoom).toBe(67)
		expect(latest.viewer?.state.zoomMode).toBe("custom")
	})

	it("opens a landscape page whole, and at 100 % in a wide view", async () => {
		stubLayout(232, 82)

		const landscape = fakePdfJs([fakePage([], [], 50)])

		await mount(landscape.pdfjs, landscape.opened)
		// min((232 - 32) / 100, (82 - 32) / 50)
		expect(latest.viewer?.state.scale).toBe(1)
	})

	it("never opens past 100 %", async () => {
		stubLayout(2000, 2000)

		const { pdfjs, opened } = fakePdfJs([fakePage([], [], 200)])

		await mount(pdfjs, opened)
		expect(latest.viewer?.state.zoom).toBe(100)
	})
})

describe("usePdfViewer page steps", () => {
	it("steps each Next from the last target while the scroll runs, and from the page in view once it settles", async () => {
		const scroll = stubLayout(400, 300)
		const pages = [fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200)]
		const { pdfjs, opened } = fakePdfJs(pages)

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement

		act(() => {
			latest.viewer?.dispatch({ type: "page.next" })
			latest.viewer?.dispatch({ type: "page.next" })
		})
		expect(scrolled).toEqual([pageElement(2), pageElement(3)])

		// The scroll reaches page 3: the target is met.
		scroll.top = 632
		scroller.dispatchEvent(new Event("scroll"))
		await settle()
		expect(latest.viewer?.state.page).toBe(3)

		// Scrolled back by keyboard, which reports no pointer or wheel: the page in view counts again.
		scroll.top = 0
		scroller.dispatchEvent(new Event("scroll"))
		await settle()
		expect(latest.viewer?.state.page).toBe(1)
		act(() => {
			latest.viewer?.dispatch({ type: "page.next" })
		})
		expect(scrolled.at(-1)).toBe(pageElement(2))

		// The user grabbing the scroller drops the pending target.
		act(() => {
			latest.viewer?.dispatch({ type: "page.next" })
		})
		expect(scrolled.at(-1)).toBe(pageElement(3))
		scroller.dispatchEvent(new Event("pointerdown"))
		act(() => {
			latest.viewer?.dispatch({ type: "page.next" })
		})
		expect(scrolled.at(-1)).toBe(pageElement(2))
	})
})

describe("usePdfViewer pending target", () => {
	it("keeps a target standing while its scroll still moves, and drops it once the scroll stops", async () => {
		const scroll = stubLayout(400, 300)
		const { pdfjs, opened } = fakePdfJs([fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200)])

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement
		let now = 10_000

		vi.spyOn(performance, "now").mockImplementation(() => now)
		act(() => {
			latest.viewer?.dispatch({ type: "page.next" })
		})
		expect(latest.viewer?.anchorPage()).toBe(2)

		// Still moving past the first second: the target stands, though page 1 is still the one in view.
		now += 900
		scroll.top = 40
		scroller.dispatchEvent(new Event("scroll"))
		await settle()
		now += 600
		expect(latest.viewer?.state.page).toBe(1)
		expect(latest.viewer?.anchorPage()).toBe(2)

		// No scroll for a second: the page in view counts again, and a later scroll does not revive the target.
		now += 500
		expect(latest.viewer?.anchorPage()).toBe(1)
		scroller.dispatchEvent(new Event("scroll"))
		await settle()
		now -= 1500
		expect(latest.viewer?.anchorPage()).toBe(1)
	})

	it("keeps stepping from the target on keys a keymap takes, and drops it on a key left to the browser", async () => {
		stubLayout(400, 300)
		const { pdfjs, opened } = fakePdfJs([fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200), fakePage([], [], 200)])

		await mount(pdfjs, opened)

		// A host keymap as the reader's: delegated at the root, it takes N and prevents it.
		const keymap = (event: KeyboardEvent): void => {
			if (event.key !== "n") return

			event.preventDefault()
			latest.viewer?.dispatch({ type: "page.next" })
		}

		host.addEventListener("keydown", keymap)

		const scroller = host.firstElementChild as HTMLElement
		const key = (name: string): void => {
			act(() => {
				scroller.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))
			})
		}

		try {
			key("n")
			key("n")
			expect(scrolled.at(-1)).toBe(pageElement(3))
			expect(latest.viewer?.anchorPage()).toBe(3)

			key("ArrowDown")
			expect(latest.viewer?.anchorPage()).toBe(1)
		} finally {
			host.removeEventListener("keydown", keymap)
		}
	})
})

describe("usePdfViewer spreads", () => {
	it("lays pages out two a row and steps a spread at a time, keeping the page in view", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)

		const column = pageElement(1).parentElement as HTMLElement

		expect(column.classList.contains("fo-pdf-column")).toBe(true)
		expect(column.dataset["spread"]).toBeUndefined()

		act(() => {
			latest.viewer?.dispatch({ type: "view.spread", mode: "even" })
		})
		expect(column.dataset["spread"]).toBe("even")
		expect(latest.viewer?.state.spread).toBe("even")
		expect(scrolled.at(-1)).toBe(pageElement(1))

		// The cover page alone, then 2-3 and 4-5.
		act(() => {
			latest.viewer?.dispatch({ type: "page.next" })
			latest.viewer?.dispatch({ type: "page.next" })
		})
		expect(scrolled.slice(-2)).toEqual([pageElement(2), pageElement(4)])

		act(() => {
			latest.viewer?.dispatch({ type: "view.spread", mode: "none" })
		})
		expect(column.dataset["spread"]).toBeUndefined()
	})
})

// A document with optional content: pdf.js hands out a new config per call.
function withLayers(pdf: PdfDomDocument, visible: Record<string, boolean>, reads: { count: number }): PdfDomDocument {
	return {
		...pdf,
		getOptionalContentConfig: () => {
			reads.count++

			const state = { ...visible }

			return Promise.resolve({
				getOrder: () => Object.keys(state),
				getGroup: (id: string) => (id in state ? { name: `Layer ${id}`, visible: state[id] } : null),
				setVisibility: (id: string, on = true) => {
					state[id] = on
				}
			})
		}
	}
}

function LayersViewer({ pdfjs, document: pdf }: { pdfjs: PdfJsDom; document: PdfDomDocument }) {
	const viewer = usePdfViewer(pdf)

	latest.viewer = viewer

	return (
		<PdfPages
			pdfjs={pdfjs}
			{...viewer.pages}
			pageLabel={(page, total) => `Page ${String(page)} of ${String(total)}`}
		/>
	)
}

describe("usePdfViewer layers", () => {
	it("lists the layers, renders with the toggled visibility, and keeps the choice for the document opened again", async () => {
		const page = fakePage([])
		const { pdfjs, document: base } = fakePdfJs([page])
		const reads = { count: 0 }
		const pdf = withLayers(base, { "1R": true, "2R": false }, reads)
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<LayersViewer
					pdfjs={pdfjs}
					document={pdf}
				/>
			)
		})
		await settle()
		await show(1)
		expect(latest.viewer?.state.layers).toEqual([
			{ id: "1R", name: "Layer 1R", depth: 0, visible: true },
			{ id: "2R", name: "Layer 2R", depth: 0, visible: false }
		])

		// The document's own visibility: the page painted before the layers were read stays current.
		const painted = page.render.mock.calls.length

		act(() => {
			latest.viewer?.dispatch({ type: "layer.toggle", id: "2R" })
		})
		await settle()
		expect(latest.viewer?.state.layers.find(layer => layer.id === "2R")?.visible).toBe(true)
		expect(page.render.mock.calls.length).toBe(painted + 1)

		const config = await (page.render.mock.calls.at(-1)?.[0].optionalContentConfigPromise as Promise<{
			getGroup: (id: string) => unknown
		}>)

		expect(config.getGroup("2R")).toEqual({ name: "Layer 2R", visible: true })

		// A reopen (a new document of the same file) starts from the reader's choice.
		const reopened = withLayers({ ...base }, { "1R": true, "2R": false }, reads)

		act(() => {
			root.render(
				<LayersViewer
					pdfjs={pdfjs}
					document={reopened}
				/>
			)
		})
		await settle()
		expect(reads.count).toBe(2)
		expect(latest.viewer?.state.layers.find(layer => layer.id === "2R")?.visible).toBe(true)
	})

	it("shows no layers for a document without optional content, and renders with its own visibility", async () => {
		const page = fakePage([])
		const { pdfjs, opened } = fakePdfJs([page])

		await mount(pdfjs, opened)
		await show(1)
		expect(latest.viewer?.state.layers).toEqual([])
		expect(page.render).toHaveBeenCalled()
		expect(page.render.mock.calls.every(([params]) => params.optionalContentConfigPromise === undefined)).toBe(true)
	})
})

describe("usePdfViewer presentation", () => {
	it("goes full screen on the pages, fits a page at a time, steps on keys, and puts the view back on leaving", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)

		const scroller = host.firstElementChild as HTMLElement
		let fullscreen: Element | null = null
		const request = vi.fn(() => {
			fullscreen = scroller

			return Promise.resolve()
		})

		Object.defineProperty(scroller, "requestFullscreen", { value: request, configurable: true })
		Object.defineProperty(document, "fullscreenElement", { get: () => fullscreen, configurable: true })
		act(() => {
			latest.viewer?.dispatch({ type: "view.spread", mode: "odd" })
			latest.viewer?.dispatch({ type: "view.presentation" })
		})
		expect(request).toHaveBeenCalledOnce()
		act(() => {
			document.dispatchEvent(new Event("fullscreenchange"))
		})
		await settle()
		expect(latest.viewer?.state.presenting).toBe(true)
		expect(latest.viewer?.state.spread).toBe("none")
		expect(latest.viewer?.state.zoomMode).toBe("fitPage")

		// Keys step a page at a time and never reach a host's keymap.
		const outer = vi.fn()

		host.addEventListener("keydown", outer)

		const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })

		act(() => {
			scroller.dispatchEvent(key)
		})
		expect(key.defaultPrevented).toBe(true)
		expect(outer).not.toHaveBeenCalled()
		expect(scrolled.at(-1)).toBe(pageElement(2))

		// A form field's keys edit the field instead.
		const field = document.createElement("input")

		scroller.append(field)

		const typed = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true })

		act(() => {
			field.dispatchEvent(typed)
		})
		expect(typed.defaultPrevented).toBe(false)
		expect(outer).toHaveBeenCalledTimes(1)
		expect(scrolled.at(-1)).toBe(pageElement(2))
		field.remove()

		// A focused link takes Enter and a focused button takes Space for itself; other step keys still turn the page.
		const link = document.createElement("a")

		link.className = "fo-pdf-link"
		link.setAttribute("role", "link")
		link.tabIndex = 0
		scroller.append(link)

		const control = document.createElement("div")

		control.setAttribute("role", "button")
		control.tabIndex = 0
		scroller.append(control)

		const follow = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
		const turns = scrolled.length

		act(() => {
			link.dispatchEvent(follow)
		})
		expect(follow.defaultPrevented).toBe(false)
		expect(outer).toHaveBeenCalledTimes(2)
		expect(scrolled.length).toBe(turns)

		const press = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })

		act(() => {
			control.dispatchEvent(press)
		})
		expect(press.defaultPrevented).toBe(false)
		expect(outer).toHaveBeenCalledTimes(3)
		expect(scrolled.length).toBe(turns)

		// A link ignores Space, so Space on it turns the page once and stays out of the host's keymap.
		const spaced = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })

		act(() => {
			link.dispatchEvent(spaced)
		})
		expect(spaced.defaultPrevented).toBe(true)
		expect(outer).toHaveBeenCalledTimes(3)
		expect(scrolled.length).toBe(turns + 1)
		expect(scrolled.at(-1)).toBe(pageElement(2))

		const onward = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })

		act(() => {
			link.dispatchEvent(onward)
		})
		expect(onward.defaultPrevented).toBe(true)
		expect(outer).toHaveBeenCalledTimes(3)
		expect(scrolled.length).toBe(turns + 2)
		link.remove()
		control.remove()

		fullscreen = null
		act(() => {
			document.dispatchEvent(new Event("fullscreenchange"))
		})
		await settle()
		expect(latest.viewer?.state.presenting).toBe(false)
		expect(latest.viewer?.state.spread).toBe("odd")
		Reflect.deleteProperty(document, "fullscreenElement")
	})

	it("brings the page back on entering and leaving when neither the zoom nor the spread changes", async () => {
		const { pdfjs, opened } = fakePdfJs([fakePage([]), fakePage([]), fakePage([])])

		await mount(pdfjs, opened)

		const scroll = stubLayout(400, 400)
		const scroller = host.firstElementChild as HTMLElement
		let fullscreen: Element | null = null

		Object.defineProperty(document, "fullscreenElement", { get: () => fullscreen, configurable: true })

		// The view already shows whole pages, so the presentation's fit gives the same zoom.
		act(() => latest.viewer?.dispatch({ type: "zoom.fitPage" }))
		await settle()

		const zoom = latest.viewer?.state.scale

		scroll.top += pageElement(2).getBoundingClientRect().top
		act(() => {
			scroller.dispatchEvent(new Event("scroll"))
		})
		await settle()
		expect(latest.viewer?.state.page).toBe(2)
		expect(zoom).toBeGreaterThan(1)

		for (const element of [scroller, null]) {
			scrolled.length = 0
			fullscreen = element
			act(() => {
				document.dispatchEvent(new Event("fullscreenchange"))
			})
			await settle()
			expect(latest.viewer?.state.presenting).toBe(element !== null)
			expect(latest.viewer?.state.scale).toBe(zoom)
			expect(scrolled).toEqual([pageElement(2)])
		}

		Reflect.deleteProperty(document, "fullscreenElement")
	})
})

describe("PdfPages detail canvas", () => {
	it("draws the part in view again at full sharpness over a page the byte cap rendered softer", async () => {
		const page = fakePage([])
		// MuPDF's render reads the canvas size as it is called.
		const sizes: [number, number][] = []

		page.render.mockImplementation(params => {
			if (params.canvas instanceof HTMLCanvasElement) sizes.push([params.canvas.width, params.canvas.height])

			return { promise: Promise.resolve(), cancel: vi.fn() }
		})

		const { pdfjs, document: pdf } = fakePdfJs([page])
		const root = createRoot(host)

		roots.push(root)
		act(() => {
			root.render(
				<DetailViewer
					pdfjs={pdfjs}
					document={pdf}
				/>
			)
		})
		await settle()

		const scroller = host.firstElementChild as HTMLElement

		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			const box = this === scroller ? { left: 0, top: 0, right: 50, bottom: 50 } : { left: -40, top: -40, right: 110, bottom: 110 }

			return {
				...box,
				x: box.left,
				y: box.top,
				width: box.right - box.left,
				height: box.bottom - box.top,
				toJSON: () => box
			} as DOMRect
		})
		await show(1)

		// The whole page (150 × 150 at 100 %) was capped; the 50 × 50 in view at (40, 40) renders at the full ratio.
		const detail = host.querySelector<HTMLCanvasElement>(".fo-pdf-detail")

		expect(detail).not.toBeNull()
		expect(page.render.mock.calls.at(-1)?.[0].transform).toEqual([1, 0, 0, 1, -40, -40])
		expect(sizes.at(-1)).toEqual([50, 50])
		expect(detail?.hidden).toBe(false)
		expect(detail?.style.left).toBe("40px")
		expect(detail?.style.width).toBe("50px")
	})
})

function DetailViewer({ pdfjs, document: pdf }: { pdfjs: PdfJsDom; document: PdfDomDocument }) {
	const viewer = usePdfViewer(pdf)

	latest.viewer = viewer

	return (
		<PdfPages
			pdfjs={pdfjs}
			{...viewer.pages}
			pageLabel={(page, total) => `Page ${String(page)} of ${String(total)}`}
			maxCanvasBytes={150 * 150}
		/>
	)
}
