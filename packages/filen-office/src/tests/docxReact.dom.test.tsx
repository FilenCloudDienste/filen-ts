// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FontFaceDescriptor, FontHost } from "@filen/office/core/fonts"
import { bytesSource } from "@filen/office/core/opc"
import {
	DOCX_VIEWER_CAPABILITIES,
	isDocxCommandEnabled,
	parseDocxViewerCommand,
	stepZoom,
	fitWidthZoom,
	type DocxEvent,
	type DocxHost,
	type DocxListener,
	type DocxPageData,
	type DocxSessionApi,
	type DocxTextStyle,
	type DocxViewerState
} from "@filen/office/dom/docx"
import {
	DocxDocumentStore,
	DocxMediaCache,
	DocxPages,
	findInDocument,
	linkActivator,
	paintPage,
	useDocxDocument,
	useDocxViewer,
	type DocxDocument,
	type DocxPagesHandle,
	type DocxViewer,
	type DocxSource,
	type DocxTables
} from "@filen/office/react/docx"
import { classicScrollbars } from "./scrollbars.dom"

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

const STYLE: DocxTextStyle = {
	font: '400 16px "fo1a2b-carlito", sans-serif',
	smallCapsFont: '400 11.2px "fo1a2b-carlito", sans-serif',
	color: "C00000",
	kerning: true,
	letterSpacing: 0,
	scaleX: 1,
	shift: 0,
	ascent: 12,
	descent: 4,
	revision: 0
}

// A page with one line per text: fragments cover each text whole.
function page(index: number, texts: readonly string[], links: readonly number[] = []): DocxPageData {
	const lineFloats: number[] = []
	const lineInts: number[] = []
	const fragmentFloats: number[] = []
	const fragmentInts: number[] = []

	texts.forEach((text, line) => {
		lineFloats.push(96 + line * 20, 20, 112 + line * 20, 96, text.length * 8)
		lineInts.push(line, 1, 0, text.length, 1 | 256, line, 0)
		fragmentFloats.push(96, text.length * 8, 0, 0)
		fragmentInts.push(0, text.length, 0, 0, 0)
	})

	return {
		index,
		number: index + 1,
		numberText: String(index + 1),
		section: 0,
		width: 816,
		height: 1056,
		lineCount: texts.length,
		fragmentCount: texts.length,
		decorationCount: 0,
		lineFloats: Float32Array.from(lineFloats),
		lineInts: Int32Array.from(lineInts),
		fragmentFloats: Float32Array.from(fragmentFloats),
		fragmentInts: Int32Array.from(fragmentInts),
		decorationFloats: new Float32Array(0),
		decorationInts: new Int32Array(0),
		graphicCount: 0,
		graphicFloats: new Float32Array(0),
		graphicInts: new Int32Array(0),
		objectCount: 0,
		objectFloats: new Float32Array(0),
		objectInts: new Int32Array(0),
		objectKinds: new Uint8Array(0),
		sourceCount: texts.length,
		sourceInts: Int32Array.from(texts.flatMap((_, line) => [0, 0, line, 0])),
		sourceTexts: texts,
		linkCount: links.length / 4,
		linkInts: Int32Array.from(links)
	}
}

const TABLES: DocxTables = {
	styles: [STYLE],
	decorations: [],
	links: [
		{ kind: "external", href: "https://example.com", tooltip: "Example" },
		{ kind: "internal", anchor: "target", tooltip: undefined }
	]
}

describe("paintPage", () => {
	it("draws text as positioned spans with validated styles and marks links", () => {
		const painted = paintPage(page(0, ["Hello <b>world</b>", "second"], [0, 0, 5, 0, 1, 0, 6, 1]), { document, tables: TABLES })
		const spans = painted.root.querySelectorAll<HTMLElement>(".fo-docx-run")

		expect(spans).toHaveLength(2)
		expect(spans[0]?.textContent).toBe("Hello <b>world</b>")
		expect(painted.root.querySelector("b")).toBeNull()
		expect(spans[0]?.style.left).toBe("96px")
		// Baseline 112 minus the font's ascent 12, inside its line's group at the line's top (96).
		expect(spans[0]?.parentElement?.style.top).toBe("96px")
		expect(spans[0]?.style.top).toBe("4px")
		expect(spans[0]?.style.lineHeight).toBe("16px")
		expect(spans[0]?.style.color).toMatch(/^(#c00000|rgb\(192, 0, 0\))$/i)
		// A link over part of a fragment is an inline child; over all of it, the span itself.
		const partial = spans[0]?.querySelector<HTMLElement>("[data-fo-link]")

		expect(partial?.textContent).toBe("Hello")
		expect(partial?.dataset["foLink"]).toBe("0")
		expect(partial?.getAttribute("role")).toBe("link")
		expect(partial?.title).toBe("Example")
		expect(spans[0]?.dataset["foLink"]).toBeUndefined()
		expect(spans[1]?.dataset["foLink"]).toBe("1")
		expect(painted.texts.map(text => [text.source, text.start, text.end])).toEqual([
			[0, 0, 18],
			[1, 0, 6]
		])
		// Paragraph ends copy as line breaks.
		expect(painted.root.querySelectorAll(".fo-docx-eol")).toHaveLength(2)
	})

	it("copies a soft-wrapped paragraph with its spaces and keeps logical order for right-to-left runs", () => {
		const text = "abc def ghi"
		const data = page(0, [text])
		// Two lines of one paragraph: "abc " | "def ghi" (the second line a reversed right-to-left pair).
		const wrapped: DocxPageData = {
			...data,
			lineCount: 2,
			fragmentCount: 3,
			lineFloats: Float32Array.from([96, 20, 112, 96, 32, 116, 20, 132, 96, 56]),
			lineInts: Int32Array.from([0, 1, 0, 4, 0, 0, 0, 1, 2, 4, 11, 1 | 128, 0, 0]),
			fragmentFloats: Float32Array.from([96, 32, 0, 0, 96, 24, 0, 0, 128, 24, 0, 0]),
			fragmentInts: Int32Array.from([0, 3, 0, 0, 0, 8, 11, 0, 1 << 8, 0, 4, 7, 0, 1 << 8, 0])
		}
		const painted = paintPage(wrapped, { document, tables: TABLES })
		const order = Array.from(painted.root.querySelectorAll(".fo-docx-text > .fo-docx-line > span"), span => span.textContent)

		expect(order).toEqual(["abc", " ", "def", "ghi", "\n"])
		expect(painted.texts.map(item => item.start)).toEqual([0, 4, 8])
	})

	it("never lets a style value through that is not what the engine produces", () => {
		const hostile: DocxTextStyle = { ...STYLE, font: '400 16px "x"; background:url(https://evil.test)', color: "red;x:y" }
		const painted = paintPage(page(0, ["text"]), { document, tables: { ...TABLES, styles: [hostile] } })
		const span = painted.root.querySelector<HTMLElement>(".fo-docx-run")

		expect(span?.getAttribute("style") ?? "").not.toContain("evil")
		expect(span?.getAttribute("style") ?? "").not.toContain("red")
		expect(span?.style.font).toContain("serif")
	})
})

describe("DocxMediaCache", () => {
	function session(media: Map<string, Uint8Array>): DocxSessionApi {
		return {
			objects: () => Promise.resolve([]),
			media: partName => {
				const bytes = media.get(partName)

				return Promise.resolve(bytes === undefined ? null : { bytes, type: "image/png" })
			},
			locate: () => Promise.resolve(null),
			find: () => Promise.resolve(new Int32Array(0)),
			close: () => undefined
		}
	}

	it("does not remember a failed read: a later page asks again", async () => {
		const media = new Map<string, Uint8Array>()
		const cache = new DocxMediaCache(
			session(media),
			{ maxBytes: 1000, maxEntries: 10 },
			{ create: () => "blob:test/1", revoke: () => undefined }
		)

		expect(await cache.acquire("late.png", "image/png")).toBeUndefined()
		media.set("late.png", new Uint8Array(4))
		expect(await cache.acquire("late.png", "image/png")).toBe("blob:test/1")
	})

	it("shares URLs, keeps those in use and revokes the rest over budget and on dispose", async () => {
		const created: string[] = []
		const revoked: string[] = []
		const urls = {
			create: (_bytes: Uint8Array, type: string) => {
				const url = `blob:test/${created.length}-${type}`

				created.push(url)

				return url
			},
			revoke: (url: string) => {
				revoked.push(url)
			}
		}
		const media = new Map([
			["a.png", new Uint8Array(600)],
			["b.png", new Uint8Array(600)]
		])
		const cache = new DocxMediaCache(session(media), { maxBytes: 1000, maxEntries: 10 }, urls)
		const a1 = await cache.acquire("a.png", "image/png")
		const a2 = await cache.acquire("a.png", "image/png")

		expect(a1).toBe(a2)
		expect(created).toHaveLength(1)
		expect(await cache.acquire("missing.png", "image/png")).toBeUndefined()
		expect(await cache.acquire("a.png", "")).toBeUndefined()

		// Over budget, but a is in use: nothing is revoked.
		await cache.acquire("b.png", "image/png")
		expect(revoked).toEqual([])

		cache.release("a.png", "image/png")
		cache.release("a.png", "image/png")
		expect(revoked).toEqual([a1])

		cache.dispose()
		expect(revoked).toHaveLength(2)
	})
})

// A host whose events the test sends by hand.
function manualHost(): { host: DocxHost; emit: (event: DocxEvent) => void; closed: () => boolean; session: DocxSessionApi } {
	let listener: DocxListener = () => undefined
	let closed = false
	const session: DocxSessionApi = {
		objects: () => Promise.resolve([]),
		media: () => Promise.resolve(null),
		locate: vi.fn(() => Promise.resolve({ page: 1, y: 10 })),
		find: vi.fn(() => Promise.resolve(Int32Array.from([0, 0, 0, 4]))),
		close: () => {
			closed = true
		}
	}

	return {
		host: (_source, onEvent) => {
			listener = onEvent

			return session
		},
		emit: event => listener(event),
		closed: () => closed,
		session
	}
}

// `tables`: the batch carries the style and link tables (the first batch of a document does). `pageCount`:
// the layout's page count, by default up to the last page the batch carries (as the engine reports it).
function pagesEvent(
	pages: readonly DocxPageData[],
	final: boolean,
	tables = true,
	pageCount = pages.reduce((count, page) => Math.max(count, page.index + 1), 0)
): DocxEvent {
	return {
		type: "pages",
		pages,
		styles: tables ? [STYLE] : [],
		decorations: [],
		pageColor: "",
		links: tables ? TABLES.links : [],
		final,
		pageCount
	}
}

const flush = (): Promise<void> => act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))

// Scrolls a page container as a browser does (happy-dom keeps any position): within its content, with a scroll event.
function scrolls(pages: HTMLElement): void {
	let top = 0

	Object.defineProperty(pages, "scrollTop", {
		configurable: true,
		get: () => top,
		set: (value: number) => {
			const content = Number.parseFloat((pages.firstElementChild as HTMLElement).style.height)
			const next = Math.max(0, Math.min(value, content - pages.clientHeight))

			if (next === top) return

			top = next
			pages.dispatchEvent(new Event("scroll"))
		}
	})
}

describe("useDocxDocument and DocxPages", () => {
	let container: HTMLDivElement
	let root: Root

	beforeEach(() => {
		container = document.createElement("div")
		document.body.appendChild(container)
		root = createRoot(container)
	})

	afterEach(() => {
		act(() => root.unmount())
		container.remove()
	})

	function Probe({ source, onDocument }: { source: DocxSource; onDocument: (document: DocxDocument) => void }) {
		const document = useDocxDocument(source)

		onDocument(document)

		return (
			<DocxPages
				document={document}
				zoom={1}
				overscan={1}
				pageLabel={(index, count) => `Page ${index + 1} of ${count}`}
				onLinkActivate={linkActivator({ allow: href => href.startsWith("https:"), open: opened })}
			/>
		)
	}

	const opened = vi.fn<(href: string) => void>()

	it("scrolls to a match, sideways too where the pages are wider than the view", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		const handle = { current: null as DocxPagesHandle | null }

		function Viewer() {
			return (
				<DocxPages
					ref={value => {
						handle.current = value
					}}
					document={useDocxDocument(source)}
					zoom={2}
					pageLabel={index => `Page ${index + 1}`}
				/>
			)
		}

		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600)
		act(() => root.render(<Viewer />))
		manual.emit(pagesEvent([page(0, [`${"x".repeat(80)}needle`])], true))
		await flush()

		const pages = container.querySelector<HTMLElement>(".fo-docx-pages")

		act(() => handle.current?.scrollToMatch({ page: 0, source: 0, start: 80, end: 86 }))
		// The match's end, 96 + 86 * 8 across the page, a margin from the view's right edge.
		expect(pages?.scrollLeft).toBe(16 + (96 + 86 * 8) * 2 - 600 + 40)

		act(() => handle.current?.scrollToMatch({ page: 0, source: 0, start: 0, end: 4 }))
		expect(pages?.scrollLeft).toBe(0)
	})

	it("goes from loading through streaming to ready, mounting only the pages in view", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		let latest: DocxDocument | undefined

		act(() =>
			root.render(
				<Probe
					source={source}
					onDocument={document => (latest = document)}
				/>
			)
		)
		expect(latest?.status).toBe("loading")

		manual.emit({
			type: "opened",
			info: { variant: "docx", project: false, gate: [], estimatedPages: 40, pageWidth: 816, pageHeight: 1056, mainPartBytes: 1000 }
		})
		const pages = Array.from({ length: 30 }, (_, index) => page(index, [`Page text ${index}`], [0, 0, 4, 0]))

		manual.emit(pagesEvent(pages.slice(0, 10), false))
		await flush()
		expect(latest?.status).toBe("streaming")
		expect(latest?.pageCount).toBe(40)

		manual.emit(pagesEvent(pages, true, false))
		await flush()
		expect(latest?.status).toBe("ready")
		expect(latest?.pageCount).toBe(30)

		const mounted = container.querySelectorAll(".fo-docx-page:not([data-fo-pending])")

		expect(mounted.length).toBeGreaterThan(0)
		expect(mounted.length).toBeLessThan(5)
		expect(container.querySelector(".fo-docx-pages-content")?.getAttribute("style")).toContain("height")
	})

	it("keeps an aside free right of the pages and draws an overlay over the mounted ones", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		const frames: { index: number; left: number; width: number }[][] = []

		function Aside() {
			const document = useDocxDocument(source)

			return (
				<DocxPages
					document={document}
					zoom={1}
					overscan={0}
					asideWidth={300}
					pageLabel={index => `Page ${index + 1}`}
					overlay={mounted => {
						frames.push(mounted.map(frame => ({ index: frame.index, left: frame.left, width: frame.width })))

						return <div className="probe-overlay" />
					}}
				/>
			)
		}

		act(() => root.render(<Aside />))
		manual.emit({
			type: "opened",
			info: { variant: "docx", project: false, gate: [], estimatedPages: 1, pageWidth: 816, pageHeight: 1056, mainPartBytes: 1000 }
		})
		manual.emit(pagesEvent([page(0, ["Text"], [0, 0, 4, 0])], true, false))
		await flush()

		const last = frames[frames.length - 1]

		expect(last?.map(frame => frame.index)).toEqual([0])
		// The content is as wide as the page, its gaps and the aside; the page keeps to the left of the aside.
		expect(container.querySelector<HTMLElement>(".fo-docx-pages-content")?.style.width).toBe(`${816 + 2 * 16 + 300}px`)
		expect(last?.[0]?.left).toBe(16)
		expect(container.querySelector(".fo-docx-pages-content .probe-overlay")).not.toBeNull()
	})

	it("draws every page on the document's page colour, and on the paper again once it has none", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }

		function Coloured() {
			const document = useDocxDocument(source)

			return (
				<DocxPages
					document={document}
					zoom={1}
					overscan={0}
					pageLabel={index => `Page ${index + 1}`}
				/>
			)
		}

		act(() => root.render(<Coloured />))
		manual.emit({
			type: "opened",
			info: { variant: "docx", project: false, gate: [], estimatedPages: 1, pageWidth: 816, pageHeight: 1056, mainPartBytes: 1000 }
		})
		manual.emit({ ...pagesEvent([page(0, ["Text"])], true, false), pageColor: "FFF2CC" } as DocxEvent)
		await flush()

		const content = (): HTMLElement | null => container.querySelector<HTMLElement>(".fo-docx-pages-content")

		expect(content()?.style.getPropertyValue("--fo-page-bg")).toBe("#FFF2CC")

		manual.emit(pagesEvent([], true, false))
		await flush()
		expect(content()?.style.getPropertyValue("--fo-page-bg")).toBe("")
	})

	it("names painted form check boxes with the labels the host supplies", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }

		manual.session.objects = ids => Promise.resolve(ids.map(id => ({ kind: "checkbox" as const, id, checked: true })))

		function Labelled() {
			const document = useDocxDocument(source)

			return (
				<DocxPages
					document={document}
					zoom={1}
					overscan={0}
					pageLabel={index => `Page ${index + 1}`}
					objectLabels={{ checkbox: "Kontrollkästchen" }}
				/>
			)
		}

		act(() => root.render(<Labelled />))
		manual.emit({
			type: "opened",
			info: { variant: "docx", project: false, gate: [], estimatedPages: 1, pageWidth: 816, pageHeight: 1056, mainPartBytes: 1000 }
		})
		manual.emit(
			pagesEvent(
				[
					{
						...page(0, ["Done"]),
						objectCount: 1,
						objectFloats: Float32Array.from([96, 96, 12, 12]),
						objectInts: Int32Array.from([7, 1, 0]),
						objectKinds: Uint8Array.from([0])
					}
				],
				true
			)
		)
		await flush()
		await flush()

		const box = container.querySelector(".fo-docx-checkbox")

		expect(box?.getAttribute("role")).toBe("checkbox")
		expect(box?.getAttribute("aria-checked")).toBe("true")
		expect(box?.getAttribute("aria-label")).toBe("Kontrollkästchen")
	})

	it("centres the pages in the width a scrollbar the arriving pages bring leaves, in the commit that brings it", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		const size = { width: 1600, height: 900, scrollbar: 10 }
		const restore = classicScrollbars(size)

		function View() {
			const document = useDocxDocument(source)

			return (
				<DocxPages
					document={document}
					zoom={1}
					pageLabel={index => `Page ${index + 1}`}
				/>
			)
		}

		try {
			act(() => root.render(<View />))
			manual.emit({
				type: "opened",
				info: {
					variant: "docx",
					project: false,
					gate: [],
					estimatedPages: 1,
					pageWidth: 816,
					pageHeight: 1056,
					mainPartBytes: 1000
				}
			})
			manual.emit(pagesEvent([page(0, ["Text"], [0, 0, 4, 0])], true, false))
			await flush()

			expect(container.querySelector<HTMLElement>(".fo-docx-page")?.style.left).toBe(`${((1600 - 10 - 816) / 2) | 0}px`)
		} finally {
			restore()
		}
	})

	it("opens external links through the policy and scrolls to internal ones", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }

		act(() =>
			root.render(
				<Probe
					source={source}
					onDocument={() => undefined}
				/>
			)
		)
		manual.emit(pagesEvent([page(0, ["external", "internal"], [0, 0, 8, 0, 1, 0, 8, 1])], true))
		await flush()

		const links = container.querySelectorAll<HTMLElement>("[data-fo-link]")

		act(() => links[0]?.click())
		expect(opened).toHaveBeenCalledWith("https://example.com")

		act(() => links[1]?.click())
		expect(manual.session.locate).toHaveBeenCalledWith("target")
	})

	const pagesElement = (): HTMLElement => {
		const pages = container.querySelector<HTMLElement>(".fo-docx-pages")

		if (pages === null) throw new Error("not rendered")

		return pages
	}
	// The scroll and resize reads wait for a frame.
	const frame = (): Promise<void> => act(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))))

	it("settles the fit-to-width zoom where the page only fits without a scrollbar", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		// The page overflows at the zoom that fits the whole width, and fits at the zoom beside a scrollbar.
		const size = { width: 760, height: 905, scrollbar: 10 }
		const restore = classicScrollbars(size)
		let viewer: DocxViewer | undefined

		function Viewer() {
			viewer = useDocxViewer(useDocxDocument(source))

			return (
				<DocxPages
					{...viewer.pages}
					pageLabel={index => `Page ${index + 1}`}
				/>
			)
		}

		try {
			act(() => root.render(<Viewer />))
			manual.emit(pagesEvent([page(0, ["Text"])], true))
			await flush()
			expect(viewer?.state.zoom).toBeCloseTo((750 - 32) / 816)

			size.width = 713
			act(() => pagesElement().dispatchEvent(new Event("scroll")))
			await frame()
			expect(viewer?.state.zoom).toBeCloseTo((703 - 32) / 816)

			// Another width is fitted as it is.
			size.width = 900
			size.height = 1200
			act(() => pagesElement().dispatchEvent(new Event("scroll")))
			await frame()
			expect(viewer?.state.zoom).toBe(1)
			expect(pagesElement().style.overflowY).toBe("scroll")
		} finally {
			restore()
		}
	})

	it("fits the width the view ends at where it grows between a frame's read and its report", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		const size = { width: 600, height: 500, scrollbar: 10 }
		const restore = classicScrollbars(size)
		let grown: number | undefined
		let viewer: DocxViewer | undefined

		function Viewer() {
			viewer = useDocxViewer(useDocxDocument(source))

			return (
				<DocxPages
					{...viewer.pages}
					pageLabel={index => `Page ${index + 1}`}
					// Rendered with the width a frame read, before that width is reported.
					overlay={() => {
						size.width = grown ?? size.width

						return null
					}}
				/>
			)
		}

		try {
			act(() => root.render(<Viewer />))
			manual.emit(pagesEvent([page(0, ["Text"]), page(1, ["Text"])], true))
			await flush()
			expect(viewer?.state.zoom).toBeCloseTo((590 - 32) / 816)

			size.width = 620
			grown = 640
			act(() => pagesElement().dispatchEvent(new Event("scroll")))
			await frame()
			expect(size.width).toBe(640)
			act(() => pagesElement().dispatchEvent(new Event("scroll")))
			await frame()
			expect(viewer?.state.zoom).toBeCloseTo((630 - 32) / 816)
		} finally {
			restore()
		}
	})

	it("keeps the pages in view mounted through a zoom and reports no other page", async () => {
		const restore = classicScrollbars({ width: 1200, height: 900, scrollbar: 10 })
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		const reported: number[] = []

		function View({ zoom }: { zoom: number }) {
			return (
				<DocxPages
					document={useDocxDocument(source)}
					zoom={zoom}
					overscan={1}
					pageLabel={index => `Page ${index + 1}`}
					onPageChange={index => reported.push(index)}
				/>
			)
		}

		const mounted = (index: number): Element | null => container.querySelector(`[data-fo-page="${index}"]`)

		try {
			act(() => root.render(<View zoom={1} />))
			manual.emit(
				pagesEvent(
					Array.from({ length: 100 }, (_, index) => page(index, [`Page text ${index}`])),
					true
				)
			)
			await flush()
			scrolls(pagesElement())

			for (const [at, zooms] of [
				[50, [1.1, 0.5, 1]],
				// The end of the content: zoomed out, the position there moves up with it.
				[99, [1.25, 0.5, 1]]
			] as const) {
				act(() => {
					pagesElement().scrollTop = 16 + at * (1056 + 16)
				})
				await frame()

				for (const zoom of zooms) {
					const top = pagesElement().scrollTop
					const before = [...container.querySelectorAll("[data-fo-page]")]

					expect(before.length).toBeGreaterThan(0)
					expect(mounted(at)).not.toBeNull()

					const node = mounted(at)
					const painted = node?.querySelector(".fo-docx-page-scale")?.firstElementChild
					const last = reported[reported.length - 1]
					const reports = reported.length

					act(() => root.render(<View zoom={zoom} />))
					expect(mounted(at)).toBe(node)
					expect(painted).toBeDefined()
					expect(node?.querySelector(".fo-docx-page-scale")?.firstElementChild).toBe(painted)
					expect(pagesElement().scrollTop).not.toBe(top)
					await frame()

					if (at === 50) expect(reported.slice(reports).every(index => index === last)).toBe(true)
				}
			}
		} finally {
			restore()
		}
	})

	it("steps one page at a time where several fit the view, and turns a step off where nothing scrolls that way", async () => {
		const size = { width: 390, height: 650, scrollbar: 0 }
		const restore = classicScrollbars(size)
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		let viewer: DocxViewer | undefined

		function Viewer() {
			viewer = useDocxViewer(useDocxDocument(source))

			return (
				<DocxPages
					{...viewer.pages}
					pageLabel={index => `Page ${index + 1}`}
				/>
			)
		}

		const send = async (type: "page.next" | "page.previous"): Promise<number | undefined> => {
			act(() => viewer?.dispatch({ type }))
			await frame()

			return viewer?.state.page
		}
		const enabled = (type: "page.next" | "page.previous"): boolean => viewer !== undefined && isDocxCommandEnabled(viewer.state, type)
		const landscape = (count: number): DocxPageData[] =>
			Array.from({ length: count }, (_, index) => ({ ...page(index, ["Text"]), width: 1056, height: 816 }))

		try {
			act(() => root.render(<Viewer />))
			manual.emit(pagesEvent(landscape(2), false))
			await flush()
			// Both pages in view: nothing scrolls.
			expect(viewer?.state.page).toBe(0)
			expect(enabled("page.next")).toBe(false)
			expect(enabled("page.previous")).toBe(false)

			manual.emit(pagesEvent(landscape(10), true, false))
			await flush()
			scrolls(pagesElement())
			await frame()
			expect(viewer?.state.page).toBe(0)
			expect(enabled("page.previous")).toBe(false)

			for (const expected of [1, 2, 3, 4]) expect(await send("page.next")).toBe(expected)
			for (const expected of [3, 2, 1, 0]) expect(await send("page.previous")).toBe(expected)
			expect(enabled("page.previous")).toBe(false)

			act(() => viewer?.dispatch({ type: "page.goto", page: 5 }))
			await frame()
			expect(viewer?.state.page).toBe(5)
			expect(enabled("page.next")).toBe(true)

			act(() => viewer?.dispatch({ type: "page.goto", page: 9 }))
			await frame()
			expect(enabled("page.next")).toBe(false)
			expect(enabled("page.previous")).toBe(true)

			const end = viewer?.state.page ?? 0

			expect(await send("page.previous")).toBe(end - 1)
		} finally {
			restore()
		}
	})

	describe("an internal link clicked while the pages stream in", () => {
		const answers = new Map<string, (location: { page: number; y: number } | null) => void>()
		const pages = Array.from({ length: 20 }, (_, index) =>
			page(index, ["first", "second"], index === 0 ? [0, 0, 5, 1, 1, 0, 6, 2] : [])
		)
		const topOf = (index: number, y: number): number => index * (1056 + 16) + y

		async function open(): Promise<ReturnType<typeof manualHost>> {
			const manual = manualHost()

			answers.clear()
			manual.session.locate = anchor => new Promise(resolve => answers.set(anchor, resolve))

			const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }

			act(() =>
				root.render(
					<Probe
						source={source}
						onDocument={() => undefined}
					/>
				)
			)
			manual.emit({
				...pagesEvent(pages.slice(0, 2), false),
				links: [...TABLES.links, { kind: "internal", anchor: "other", tooltip: undefined }]
			} as DocxEvent)
			await flush()

			return manual
		}

		const click = (index: number): void => act(() => container.querySelectorAll<HTMLElement>("[data-fo-link]")[index]?.click())

		it("goes to its page once the layout has it", async () => {
			const manual = await open()

			click(0)
			manual.emit(pagesEvent(pages, true, false))
			await flush()
			answers.get("target")?.({ page: 15, y: 10 })
			await flush()
			expect(pagesElement().scrollTop).toBe(topOf(15, 10))
		})

		it("goes to its page where the answer comes before the page, and to no other afterwards", async () => {
			const manual = await open()

			click(0)
			answers.get("target")?.({ page: 15, y: 10 })
			await flush()
			expect(pagesElement().scrollTop).toBe(0)
			manual.emit(pagesEvent(pages, true, false))
			await flush()
			expect(pagesElement().scrollTop).toBe(topOf(15, 10))

			pagesElement().scrollTop = 0
			manual.emit(pagesEvent(pages.slice(0, 1), true, false, 20))
			await flush()
			expect(pagesElement().scrollTop).toBe(0)
		})

		it("waits for the pages after its own where the view cannot reach it without them", async () => {
			const restore = classicScrollbars({ width: 900, height: 900, scrollbar: 10 })

			try {
				const manual = await open()

				scrolls(pagesElement())
				click(0)
				answers.get("target")?.({ page: 10, y: 800 })
				await flush()
				manual.emit(pagesEvent(pages.slice(0, 11), false, false))
				await flush()
				manual.emit(pagesEvent(pages, true, false))
				await flush()
				expect(pagesElement().scrollTop).toBe(topOf(10, 800))

				// All in: as far as the content goes.
				pagesElement().scrollTop = 0
				await frame()
				click(0)
				answers.get("target")?.({ page: 19, y: 800 })
				await flush()
				expect(pagesElement().scrollTop).toBe(topOf(20, 16) - 900)
			} finally {
				restore()
			}
		})

		// happy-dom's WheelEvent has no modifier keys.
		it.each<[string, () => Event, boolean]>([
			["the wheel", () => new WheelEvent("wheel", { deltaY: 40, bubbles: true }), true],
			["a finger", () => new Event("touchmove", { bubbles: true }), true],
			["the scrollbar", () => new MouseEvent("pointerdown", { bubbles: true }), true],
			["a key", () => new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }), true],
			[
				"a zoom with Ctrl and the wheel",
				() => Object.defineProperty(new WheelEvent("wheel", { deltaY: 40, bubbles: true }), "ctrlKey", { value: true }),
				false
			],
			[
				"a zoom with Cmd and the wheel",
				() => Object.defineProperty(new WheelEvent("wheel", { deltaY: 40, bubbles: true }), "metaKey", { value: true }),
				false
			],
			["another key", () => new KeyboardEvent("keydown", { key: "Shift", bubbles: true }), false]
		])("is dropped once the view is scrolled by hand: %s", async (_, input, dropped) => {
			const manual = await open()

			click(0)
			act(() => pagesElement().dispatchEvent(input()))
			manual.emit(pagesEvent(pages, true, false))
			await flush()
			answers.get("target")?.({ page: 15, y: 10 })
			await flush()
			expect(pagesElement().scrollTop).toBe(dropped ? 0 : topOf(15, 10))

			// Its answer in, its page not yet: the same.
			const next = await open()

			click(0)
			answers.get("target")?.({ page: 15, y: 10 })
			await flush()
			act(() => pagesElement().dispatchEvent(input()))
			pagesElement().scrollTop = 0
			next.emit(pagesEvent(pages, true, false))
			await flush()
			expect(pagesElement().scrollTop).toBe(dropped ? 0 : topOf(15, 10))
		})

		it("goes to the last one clicked, whichever is answered first", async () => {
			const manual = await open()

			click(0)
			click(1)
			answers.get("other")?.({ page: 12, y: 0 })
			await flush()
			manual.emit(pagesEvent(pages, true, false))
			await flush()
			answers.get("target")?.({ page: 15, y: 0 })
			await flush()
			expect(pagesElement().scrollTop).toBe(topOf(12, 0))
		})
	})

	it("keeps find results when the same query is sent again", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		let viewer: DocxViewer | undefined

		function Viewer() {
			const document = useDocxDocument(source)

			viewer = useDocxViewer(document)

			return null
		}

		act(() => root.render(<Viewer />))
		manual.emit(pagesEvent([page(0, ["text text"])], true))
		await flush()

		act(() => viewer?.dispatch({ type: "find.query", query: "text" }))
		await flush()
		expect(viewer?.state.find.count).toBe(1)

		act(() => viewer?.dispatch({ type: "find.query", query: "text" }))
		await flush()
		expect(viewer?.state.find.count).toBe(1)
		expect(viewer?.state.find.active).toBe(0)
	})

	it("searches streaming pages once a frame, once more when all are in, and a new query at once", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		const frames: FrameRequestCallback[] = []
		const runFrame = (): void => {
			for (const callback of frames.splice(0)) callback(0)
		}
		let viewer: DocxViewer | undefined

		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback))
		vi.stubGlobal("cancelAnimationFrame", (frame: number) => {
			frames[frame - 1] = () => undefined
		})

		function Viewer() {
			const document = useDocxDocument(source)

			viewer = useDocxViewer(document)

			return null
		}

		try {
			act(() => root.render(<Viewer />))
			manual.emit(pagesEvent([page(0, ["text"])], false))
			await flush()

			act(() => viewer?.dispatch({ type: "find.query", query: "text" }))
			await flush()
			expect(manual.session.find).toHaveBeenCalledTimes(1)

			for (let index = 1; index <= 5; index++) act(() => manual.emit(pagesEvent([page(index, ["text"])], false, false)))
			await flush()
			expect(manual.session.find).toHaveBeenCalledTimes(1)

			act(runFrame)
			await flush()
			expect(manual.session.find).toHaveBeenCalledTimes(2)

			act(() => viewer?.dispatch({ type: "find.query", query: "tex" }))
			await flush()
			expect(manual.session.find).toHaveBeenCalledTimes(3)
			expect(manual.session.find).toHaveBeenLastCalledWith("tex", { caseSensitive: false, wholeWord: false })

			act(() => manual.emit(pagesEvent([page(6, ["text"])], true, false)))
			await flush()
			expect(manual.session.find).toHaveBeenCalledTimes(4)
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("searches whole words when asked and keeps the option for later queries", async () => {
		const manual = manualHost()
		const source: DocxSource = { host: manual.host, bytes: bytesSource(new Uint8Array(1)) }
		let viewer: DocxViewer | undefined

		function Viewer() {
			const document = useDocxDocument(source)

			viewer = useDocxViewer(document)

			return null
		}

		act(() => root.render(<Viewer />))
		manual.emit(pagesEvent([page(0, ["text text"])], true))
		await flush()

		act(() => viewer?.dispatch({ type: "find.query", query: "text" }))
		await flush()
		expect(manual.session.find).toHaveBeenLastCalledWith("text", { caseSensitive: false, wholeWord: false })
		expect(viewer?.state.find.wholeWord).toBe(false)

		act(() => viewer?.dispatch({ type: "find.query", query: "text", wholeWord: true }))
		await flush()
		expect(manual.session.find).toHaveBeenLastCalledWith("text", { caseSensitive: false, wholeWord: true })
		expect(viewer?.state.find.wholeWord).toBe(true)

		act(() => viewer?.dispatch({ type: "find.query", query: "tex" }))
		await flush()
		expect(manual.session.find).toHaveBeenLastCalledWith("tex", { caseSensitive: false, wholeWord: true })
	})

	it("reports engine errors and closes the session, and closes it on unmount", async () => {
		const manual = manualHost()
		let latest: DocxDocument | undefined

		act(() =>
			root.render(
				<Probe
					source={{ host: manual.host, bytes: bytesSource(new Uint8Array(1)) }}
					onDocument={document => (latest = document)}
				/>
			)
		)
		manual.emit({ type: "error", reason: "encrypted", message: "password" })
		await flush()
		expect(latest?.status).toBe("error")
		expect(latest?.error?.reason).toBe("encrypted")
		expect(manual.closed()).toBe(true)
	})

	it("registers replayed fonts before showing pages and removes them when the document closes", async () => {
		const manual = manualHost()
		const added: FontFaceDescriptor[] = []
		const removed: string[] = []
		let release: () => void = () => undefined
		const fontHost: FontHost = {
			addBytes: face => {
				added.push(face)

				return new Promise(resolve => {
					release = () => resolve(true)
				})
			},
			addLocal: () => Promise.resolve(false),
			remove: family => {
				removed.push(family)
			}
		}
		let latest: DocxDocument | undefined

		act(() =>
			root.render(
				<Probe
					source={{ host: manual.host, bytes: bytesSource(new Uint8Array(1)), fontHost }}
					onDocument={document => (latest = document)}
				/>
			)
		)
		manual.emit({
			type: "fonts",
			faces: [{ kind: "bytes", face: { family: "fo1a2b-carlito", weight: 400, italic: false }, bytes: new Uint8Array(4) }]
		})
		manual.emit(pagesEvent([page(0, ["text"])], true))
		await flush()
		expect(added).toHaveLength(1)
		expect(latest?.pages).toHaveLength(0)

		release()
		await flush()
		expect(latest?.pages).toHaveLength(1)

		act(() => root.render(<div />))
		await flush()
		expect(removed).toEqual(["fo1a2b-carlito"])
		expect(manual.closed()).toBe(true)
	})
})

describe("DocxDocumentStore", () => {
	it("applies events at once while nothing waits and every face is loaded, else in order once the faces are", async () => {
		const manual = manualHost()
		let release: () => void = () => undefined
		const fontHost: FontHost = {
			addBytes: () =>
				new Promise(resolve => {
					release = () => resolve(true)
				}),
			addLocal: () => Promise.resolve(false),
			remove: () => undefined
		}
		const store = new DocxDocumentStore({ host: manual.host, bytes: bytesSource(new Uint8Array(1)), fontHost })
		const stop = store.subscribe(() => undefined)
		const shown = (): (number | undefined)[] => store.getSnapshot().pages.map(page => page.index)

		// In the task that sent it (an edit's pages reach the view in the edit's render).
		manual.emit(pagesEvent([page(0, ["a"])], false))
		expect(shown()).toEqual([0])

		// A face on its way: pages wait for it, and later events wait behind them.
		manual.emit({
			type: "fonts",
			faces: [{ kind: "bytes", face: { family: "fo1a2b-carlito", weight: 400, italic: false }, bytes: new Uint8Array(4) }]
		})
		manual.emit(pagesEvent([page(1, ["b"])], false))
		manual.emit(pagesEvent([page(2, ["c"])], false))
		expect(shown()).toEqual([0])

		release()
		await flush()
		expect(shown()).toEqual([0, 1, 2])

		// Everything in again: at once.
		manual.emit(pagesEvent([page(3, ["d"])], true))
		expect(shown()).toEqual([0, 1, 2, 3])
		stop()
	})

	it("drops pages a final layout no longer has and never changes a published pages array", () => {
		const manual = manualHost()
		const store = new DocxDocumentStore({ host: manual.host, bytes: bytesSource(new Uint8Array(1)) })
		const stop = store.subscribe(() => undefined)
		const shown = (): (number | undefined)[] => store.getSnapshot().pages.map(page => page.index)

		manual.emit(pagesEvent([page(0, ["a"]), page(1, ["b"]), page(2, ["c"]), page(3, ["d"])], true))
		expect(shown()).toEqual([0, 1, 2, 3])

		const before = store.getSnapshot().pages

		// An edit re-lays out page 1 and the document shrinks to two pages.
		const relaid = page(1, ["b2"])

		manual.emit(pagesEvent([relaid], true, false, 2))

		const after = store.getSnapshot()

		expect(shown()).toEqual([0, 1])
		expect(after.pageCount).toBe(2)
		expect(after.pages[1]).toBe(relaid)
		expect(after.pages).not.toBe(before)
		expect(before.map(page => page.index)).toEqual([0, 1, 2, 3])

		// A shrink with no page laid out again still drops the rest.
		manual.emit(pagesEvent([], true, false, 1))
		expect(shown()).toEqual([0])

		// A non-final batch never drops pages: its count may lag the layout.
		manual.emit(pagesEvent([page(1, ["b3"]), page(2, ["c3"])], false, false, 1))
		expect(shown()).toEqual([0, 1, 2])
		stop()
	})
})

describe("find and viewer commands", () => {
	it("finds across pages once per match, case-insensitively by default", () => {
		const pages = [page(0, ["Alpha beta ALPHA", "gamma"]), page(1, ["alphabet (a.*)"])]

		expect(findInDocument(pages, "alpha").map(match => [match.page, match.source, match.start])).toEqual([
			[0, 0, 0],
			[0, 0, 11],
			[1, 0, 0]
		])
		expect(findInDocument(pages, "alpha", { caseSensitive: true })).toHaveLength(1)
		expect(findInDocument(pages, "(a.*)")).toHaveLength(1)
		expect(findInDocument(pages, "")).toEqual([])
	})

	it("validates bridge commands and computes enablement and zoom steps", () => {
		expect(parseDocxViewerCommand({ type: "zoom.set", zoom: 99 })).toEqual({ type: "zoom.set", zoom: 4 })
		expect(parseDocxViewerCommand({ type: "page.goto", page: -1 })).toBeUndefined()
		expect(parseDocxViewerCommand({ type: "eval" })).toBeUndefined()
		expect(parseDocxViewerCommand("zoom.in")).toBeUndefined()
		expect(parseDocxViewerCommand({ type: "find.query", query: "a", caseSensitive: true, wholeWord: true })).toEqual({
			type: "find.query",
			query: "a",
			caseSensitive: true,
			wholeWord: true
		})
		expect(parseDocxViewerCommand({ type: "find.query", query: "a", wholeWord: "yes" })).toEqual({ type: "find.query", query: "a" })

		const state: DocxViewerState = {
			status: "ready",
			capabilities: DOCX_VIEWER_CAPABILITIES,
			page: 0,
			pageCount: 3,
			pageCountFinal: true,
			zoom: 1,
			zoomMode: "custom",
			find: { open: false, query: "", caseSensitive: false, wholeWord: false, count: 0, capped: false, active: -1 }
		}

		expect(state.capabilities.readOnly).toBe(true)
		expect(isDocxCommandEnabled(state, "page.previous")).toBe(false)
		expect(isDocxCommandEnabled(state, "page.next")).toBe(true)
		expect(isDocxCommandEnabled(state, "find.next")).toBe(false)

		const middle: DocxViewerState = { ...state, page: 1 }

		expect(isDocxCommandEnabled({ ...middle, scrollRoom: { back: false, forward: true } }, "page.previous")).toBe(false)
		expect(isDocxCommandEnabled({ ...middle, scrollRoom: { back: false, forward: true } }, "page.next")).toBe(true)
		expect(isDocxCommandEnabled({ ...middle, scrollRoom: { back: true, forward: false } }, "page.next")).toBe(false)
		expect(isDocxCommandEnabled({ ...middle, scrollRoom: { back: false, forward: false } }, "page.goto")).toBe(true)
		expect(stepZoom(1, 1)).toBe(1.1)
		expect(stepZoom(1, -1)).toBe(0.9)
		expect(fitWidthZoom(500, 816, 16)).toBeCloseTo((500 - 32) / 816)
		expect(fitWidthZoom(5000, 816, 16)).toBe(1)
	})
})
