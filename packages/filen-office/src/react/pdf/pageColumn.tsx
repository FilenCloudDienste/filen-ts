import {
	createContext,
	use,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type CSSProperties,
	type MouseEvent,
	type ReactNode,
	type RefObject
} from "react"
import {
	pageMatchRange,
	pdfBox,
	pdfBoxCovers,
	pdfCanvasDims,
	pdfDetailRegion,
	pdfLinks,
	pdfPageRotation,
	pdfRenderRatio,
	pdfRenderTransform,
	resolveDestination,
	PDF_PAGE_EVICT_MARGIN_PX,
	PDF_PAGE_RENDER_MARGIN_PX,
	PDF_ZOOM_RENDER_DELAY_MS,
	PDF_FIND_INTS,
	type PdfBox,
	type PdfDestination,
	type PdfPage as PdfPageProxy,
	type PdfRect,
	type PdfRenderTask,
	type PdfSpreadMode,
	type PdfViewport
} from "../../dom/pdf/index"
import { paintMatches } from "./highlight"
import { isSameFile } from "./sameFile"
import { buildStructTree, type StructTree } from "./structTree"
import { documentStructPrefix, pageStructTree } from "../../dom/pdf/structGate"
import { usePixelRatio } from "../shared/pixelRatio"
import type { PdfDomDocument, PdfJsDom, PdfTextLayer } from "./types"

// The page column, unstyled, for either engine: a document is anything with pdf.js's page contract (PdfDomDocument:
// viewports, rendering into a canvas, text content, annotations), pdf.js's own or the editor's MuPDF one
// (react/pdfedit). Every page gets a sized wrapper at once (so the scroll height is right): a slot with no hooks of
// its own beyond its watch, sized imperatively, so a zoom or a turn re-renders none of them. Only pages within the
// evict margin mount a page view (a canvas, a text layer and links, and the state behind them), which reads the
// scale, the turn and find from context: a zoom step, a turn or a find result re-renders the few pages mounted, not
// all N. A page renders once it nears the view and unmounts, releasing its canvas, text layer and engine resources,
// once it is far away again, so a long document never holds more than a screenful or so of bitmaps or page views.
// Three IntersectionObservers serve all pages. A page reads its page only once it nears the view (a long
// document opens without a worker round trip per page); until then it is sized from page 1, as pdf.js's own viewer
// does. Pages near the view but outside it wait until a page in it has painted, so the first paint has the file's
// reads and pdf.js's worker to itself. A new document (the editor taking over from the viewer) keeps every page's size and painted bitmap until its
// own page has been read and drawn, so the view neither jumps nor blanks.

// The largest canvas a page allocates: WebKit refuses canvases over 16,777,216 pixels, and a large page zoomed
// in on a high-density screen would pass that. Above it the page renders at a lower pixel ratio.
export const PDF_MAX_PAGE_CANVAS_BYTES = 64 * 1024 * 1024

// The text layers built and not yet torn down, per pdf.js module. pdf.js measures spans on canvases it appends to the
// body and removes them only in TextLayer.cleanup(), which it runs as one of its own documents is destroyed; the
// editor's MuPDF document never is, and a pdf.js document destroyed while a layer still renders leaves them too. So
// the last layer to go cleans up once it has settled (cleanup skips while any layer is pending).
const liveTextLayers = new Map<PdfJsDom["TextLayer"], number>()

// Joined to the package's own classes, which @filen/office/css/pdf.css styles (the host imports it).
export interface PdfPagesClassNames {
	readonly column?: string
	readonly page?: string
	// `painted`: the canvas holds a bitmap to show (after a zoom, the previous one stretched until the sharper one
	// replaces it).
	readonly canvas?: (painted: boolean) => string
	readonly textLayer?: string
	readonly link?: string
}

export interface PdfPagesFind {
	// All matches (PDF_FIND_INTS each), or null.
	readonly matches: Int32Array | null
	readonly active: number
	// Changes each time the active match should be scrolled to.
	readonly reveal: number
}

// The optional content visibility the pages render with: `epoch` changes with every toggle, which paints them again.
export interface PdfPagesLayers {
	readonly config: Promise<unknown>
	readonly epoch: number
}

export interface PdfPagesBinding {
	readonly document: PdfDomDocument
	readonly scale: number
	// The view's turn, added to each page's own /Rotate (0, 90, 180 or 270).
	readonly rotation: number
	// Pages side by side (pdf.css lays the column out as two columns).
	readonly spread: PdfSpreadMode
	// Null: the document's own visibility.
	readonly layers: PdfPagesLayers | null
	readonly find: PdfPagesFind
	readonly scrollerRef: RefObject<HTMLDivElement | null>
	readonly registerPage: (page: number, element: HTMLElement | null) => void
	// An in-document link was followed.
	readonly onNavigate: (to: PdfDestination) => void
}

// What a host draws over a page (an editor's form fields and tools): given the page's viewport, which maps the page's
// bottom-left user space to its box; shown while the page is near the view.
export type PdfPageOverlay = (page: number, viewport: PdfViewport) => ReactNode

export interface PdfPagesProps extends PdfPagesBinding {
	readonly pdfjs: PdfJsDom
	readonly className?: string
	readonly classNames?: PdfPagesClassNames
	// The canvas's accessible name and an in-document link's (the page it leads to).
	readonly pageLabel: (page: number, total: number) => string
	// Shown over a page until its canvas has painted.
	readonly placeholder?: ReactNode
	// Narrows the shared link policy for external links (never widens it).
	readonly allowLink?: (url: string) => boolean
	readonly maxCanvasBytes?: number
	// The scroller's (-1: focusable from code, so a closed find bar can hand focus back).
	readonly tabIndex?: number
	// On the scroller: a host's link handling (external links are anchors with target _blank).
	readonly onClick?: (event: MouseEvent<HTMLDivElement>) => void
	readonly onAuxClick?: (event: MouseEvent<HTMLDivElement>) => void
	readonly overlay?: PdfPageOverlay
	// A tagged formula's MathML to MathML elements only (a dedicated sanitizer); without it a formula reads as its text.
	readonly sanitizeMathML?: (markup: string) => Node | null
}

// A page's size before page 1 has been read.
const DEFAULT_PAGE_WIDTH = 300
const DEFAULT_PAGE_HEIGHT = 400

function classes(own: string, host: string | undefined): string {
	return host === undefined || host.length === 0 ? own : `${own} ${host}`
}

type EntryHandler = (entry: IntersectionObserverEntry) => void

// The observers for every page: one at the render margin (the render gate), one at the evict margin and one at the
// view itself (a page in view renders at once). The page in view is measured by the viewer from the page boxes, not
// from these. Pages register before the scroller attaches (children's effects run first); they are observed once it
// does.
class PageWatcher {
	private readonly renders = new Map<Element, EntryHandler>()
	private readonly evicts = new Map<Element, EntryHandler>()
	private readonly shows = new Map<Element, EntryHandler>()
	private render: IntersectionObserver | null = null
	private evict: IntersectionObserver | null = null
	private shown: IntersectionObserver | null = null
	// Open once a page has painted (or its render settled otherwise); until then pages in the render margin wait.
	private painted = false
	private readonly waiting = new Set<() => void>()

	attach(root: Element): void {
		const dispatch =
			(handlers: Map<Element, EntryHandler>) =>
			(entries: IntersectionObserverEntry[]): void => {
				for (const entry of entries) handlers.get(entry.target)?.(entry)
			}

		this.render = new IntersectionObserver(dispatch(this.renders), { root, rootMargin: `${String(PDF_PAGE_RENDER_MARGIN_PX)}px 0px` })
		this.evict = new IntersectionObserver(dispatch(this.evicts), { root, rootMargin: `${String(PDF_PAGE_EVICT_MARGIN_PX)}px 0px` })
		this.shown = new IntersectionObserver(dispatch(this.shows), { root })

		for (const element of this.renders.keys()) {
			this.render.observe(element)
			this.evict.observe(element)
			this.shown.observe(element)
		}
	}

	detach(): void {
		this.render?.disconnect()
		this.evict?.disconnect()
		this.shown?.disconnect()
		this.render = null
		this.evict = null
		this.shown = null
	}

	watch(element: Element, onRender: EntryHandler, onEvict: EntryHandler, onShow: EntryHandler): () => void {
		this.renders.set(element, onRender)
		this.evicts.set(element, onEvict)
		this.shows.set(element, onShow)
		this.render?.observe(element)
		this.evict?.observe(element)
		this.shown?.observe(element)

		return () => {
			this.renders.delete(element)
			this.evicts.delete(element)
			this.shows.delete(element)
			this.render?.unobserve(element)
			this.evict?.unobserve(element)
			this.shown?.unobserve(element)
		}
	}

	// Runs `run` once a page has painted (at once if one has); the returned function drops it.
	afterFirstPaint(run: () => void): () => void {
		if (this.painted) {
			run()

			return () => undefined
		}

		this.waiting.add(run)

		return () => {
			this.waiting.delete(run)
		}
	}

	// A page's render settled: drawn or failed (a page that cannot paint never holds the others back).
	settled(): void {
		if (this.painted) return

		this.painted = true

		for (const run of [...this.waiting]) run()

		this.waiting.clear()
	}
}

type PageLink =
	| { readonly kind: "external"; readonly rect: PdfRect; readonly url: string }
	| { readonly kind: "internal"; readonly rect: PdfRect; readonly to: PdfDestination }

// The page slots' sizes and what outlives a page view's unmount. Sizes are kept unscaled and unturned (the page's
// own /Rotate applied), written straight to the slots: a zoom or a turn is one pass over N wrappers' styles and no
// React render. A page not read yet takes page 1's size (or a default before that); a page read keeps its size
// while it is unmounted, so the scroll height stays right, and is read again from each new document (an edit may
// have turned, removed or moved it), mounted or not, unless that is the same file opened again.
class PageSlots {
	private readonly elements = new Map<number, HTMLElement>()
	private widths = new Float64Array(0)
	private heights = new Float64Array(0)
	// The page object each size was read from: a new document handing out the same object leaves the size alone. Null
	// for a size kept from an earlier opening of the same file.
	private sources: (object | null)[] = []
	// The document the sizes are read from.
	private document: PdfDomDocument | null = null
	private fallback: readonly [number, number] | null = null
	private scale = 1
	private turned = false
	// Pages with a view mounted.
	private readonly mounted = new Set<number>()
	// The last find reveal handled, shared: a page view mounted again must not scroll to a match revealed before.
	private revealed = 0
	// Each page's links as fetched, kept across its view's unmounts (the round trip is paid already) for as long as the
	// pages keep their order.
	private readonly links = new WeakMap<
		object,
		{
			readonly pageOrder: number | undefined
			readonly allowLink: ((url: string) => boolean) | undefined
			readonly links: readonly PageLink[]
		}
	>()

	attach(page: number, element: HTMLElement): void {
		this.elements.set(page, element)
		this.apply(page, element)
	}

	detach(page: number, element: HTMLElement): void {
		if (this.elements.get(page) === element) this.elements.delete(page)
	}

	// The column's layout: the page count, zoom, turn and page 1's size, applied to every slot.
	layout(total: number, scale: number, turned: boolean, fallback: readonly [number, number] | null): void {
		if (this.widths.length !== total) {
			const widths = new Float64Array(total).fill(Number.NaN)
			const heights = new Float64Array(total).fill(Number.NaN)
			const kept = Math.min(total, this.widths.length)

			widths.set(this.widths.subarray(0, kept))
			heights.set(this.heights.subarray(0, kept))
			this.widths = widths
			this.heights = heights
			this.sources.length = total
		}

		this.scale = scale
		this.turned = turned
		this.fallback = fallback

		for (const [page, element] of this.elements) this.apply(page, element)
	}

	// A page read: its unscaled, unturned size (NaN: sized like a page not read).
	read(page: number, width: number, height: number, source: object | null): void {
		if (page < 1 || page > this.widths.length) return

		this.widths[page - 1] = width
		this.heights[page - 1] = height
		this.sources[page - 1] = source

		const element = this.elements.get(page)

		if (element !== undefined) this.apply(page, element)
	}

	private apply(page: number, element: HTMLElement): void {
		const width = this.widths[page - 1] ?? Number.NaN
		const height = this.heights[page - 1] ?? Number.NaN
		let size: readonly [number, number]

		if (!Number.isNaN(width) && !Number.isNaN(height)) size = [width, height]
		else if (this.fallback !== null) size = this.fallback
		else {
			// Before page 1 is read: a fixed size, at no zoom.
			element.style.width = `${String(DEFAULT_PAGE_WIDTH)}px`
			element.style.height = `${String(DEFAULT_PAGE_HEIGHT)}px`

			return
		}

		const [across, down] = this.turned ? [size[1], size[0]] : size

		element.style.width = `${String(across * this.scale)}px`
		element.style.height = `${String(down * this.scale)}px`
	}

	// A new document: every page read before is read again from it (an engine hands out the pages it holds already
	// without a round trip, and the same object for a page a change left alone). Until then each keeps the size it had,
	// so the view does not jump; a page the new document cannot give is sized like a page not read. The same file opened
	// again has the same sizes, and reading them would load most of what the reopen let go: only the closed document's
	// page objects go.
	reread(document: PdfDomDocument): void {
		if (document === this.document) return

		const previous = this.document

		this.document = document

		if (previous === null) return

		if (isSameFile(previous, document)) {
			this.sources.fill(null)

			return
		}

		for (let index = 0; index < this.widths.length; index++) {
			if (Number.isNaN(this.widths[index])) continue

			const page = index + 1

			void document.getPage(page).then(
				proxy => {
					if (this.document !== document || this.sources[index] === proxy) return

					const base = proxy.getViewport({ scale: 1, rotation: pdfPageRotation(proxy.rotate, 0) })

					this.read(page, base.width, base.height, proxy)
				},
				() => {
					if (this.document === document) this.read(page, Number.NaN, Number.NaN, null)
				}
			)
		}
	}

	mount(page: number): () => void {
		this.mounted.add(page)

		return () => {
			this.mounted.delete(page)
		}
	}

	// The active match is on a page with no view: bring its slot into view, which mounts it.
	revealUnmounted(page: number, reveal: number): void {
		if (reveal === 0 || reveal === this.revealed || this.mounted.has(page)) return

		this.elements.get(page)?.scrollIntoView({ block: "start" })
	}

	// Whether `reveal` still asks to be handled; `take` records it as handled.
	pendingReveal(reveal: number): boolean {
		return reveal !== 0 && reveal !== this.revealed
	}

	takeReveal(reveal: number): void {
		this.revealed = reveal
	}

	cachedLinks(
		proxy: object,
		pageOrder: number | undefined,
		allowLink: ((url: string) => boolean) | undefined
	): readonly PageLink[] | undefined {
		const cached = this.links.get(proxy)

		return cached !== undefined && cached.pageOrder === pageOrder && cached.allowLink === allowLink ? cached.links : undefined
	}

	cacheLinks(
		proxy: object,
		pageOrder: number | undefined,
		allowLink: ((url: string) => boolean) | undefined,
		links: readonly PageLink[]
	): void {
		this.links.set(proxy, { pageOrder, allowLink, links })
	}
}

// What a mounted page view reads: changes here re-render only the page views mounted, never the slots.
interface PageColumnContext {
	readonly pdfjs: PdfJsDom
	readonly document: PdfDomDocument
	readonly total: number
	readonly scale: number
	readonly rotation: number
	// Device pixels per CSS pixel, which the canvases are drawn at.
	readonly pixelRatio: number
	readonly layers: PdfPagesLayers | null
	readonly scrollerRef: RefObject<HTMLDivElement | null>
	readonly find: PdfPagesFind
	readonly watcher: PageWatcher
	readonly slots: PageSlots
	readonly classNames: PdfPagesClassNames | undefined
	readonly pageLabel: (page: number, total: number) => string
	readonly placeholder: ReactNode
	readonly allowLink: ((url: string) => boolean) | undefined
	readonly maxCanvasBytes: number
	readonly onNavigate: (to: PdfDestination) => void
	readonly overlay: PdfPageOverlay | undefined
	readonly sanitizeMathML: ((markup: string) => Node | null) | undefined
}

const PageColumn = createContext<PageColumnContext | null>(null)

// pdf.js's text-selection aid (TextLayerBuilder and its global selection listener). The layer is spans with gaps
// between them; with nothing under the pointer in a gap, Chromium snaps a drag selection to the layer's start or
// end. Each layer ends in an .endOfContent block that covers the whole layer while a selection is made in it
// (.selecting, pdf.css), and where the browser needs it (not Firefox, not Chromium 148+) it moves next to the
// selection's moving end. One set of document listeners serves every page's layer.
const selectionLayers = new Map<HTMLElement, HTMLElement>()
let selectionListeners: AbortController | null = null
// Firefox or Chromium 148+, which select across the gaps by themselves; read once, on the first change.
let selectsAcrossGaps: boolean | undefined
let previousRange: Range | null = null

function resetSelection(end: HTMLElement, layer: HTMLElement): void {
	layer.append(end)
	end.style.width = ""
	end.style.height = ""
	end.style.userSelect = ""
	layer.classList.remove("selecting")
}

function resetSelections(): void {
	selectionLayers.forEach(resetSelection)
}

function chromiumMajor(): number | null {
	const data: unknown = Reflect.get(navigator, "userAgentData")
	const brands: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "brands") : undefined

	if (Array.isArray(brands)) {
		for (const brand of brands as unknown[]) {
			if (typeof brand === "object" && brand !== null && Reflect.get(brand, "brand") === "Chromium") {
				const version = Number.parseInt(String(Reflect.get(brand, "version")), 10)

				return Number.isFinite(version) ? version : null
			}
		}

		return null
	}

	const match = /\bChrome\/(\d+)\b/.exec(navigator.userAgent)

	return match?.[1] === undefined ? null : Number.parseInt(match[1], 10)
}

function onSelectionChange(): void {
	const selection = globalThis.document.getSelection()

	if (selection === null || selection.rangeCount === 0) {
		resetSelections()

		return
	}

	const active = new Set<HTMLElement>()

	for (let index = 0; index < selection.rangeCount; index++) {
		const range = selection.getRangeAt(index)

		for (const layer of selectionLayers.keys()) {
			if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer)
		}
	}

	for (const [layer, end] of selectionLayers) {
		if (active.has(layer)) layer.classList.add("selecting")
		else resetSelection(end, layer)
	}

	if (selectsAcrossGaps === undefined) {
		const first = selectionLayers.values().next().value

		// pdf.css gives .endOfContent -moz-user-select: none, which only Firefox reports back.
		selectsAcrossGaps =
			(first !== undefined && getComputedStyle(first).getPropertyValue("-moz-user-select") === "none") ||
			(chromiumMajor() ?? 0) >= 148
	}

	if (selectsAcrossGaps) return

	const range = selection.getRangeAt(0)
	const modifyStart =
		previousRange !== null &&
		(range.compareBoundaryPoints(Range.END_TO_END, previousRange) === 0 ||
			range.compareBoundaryPoints(Range.START_TO_END, previousRange) === 0)
	let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer

	if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode

	if (anchor instanceof Element && anchor.classList.contains("highlight")) anchor = anchor.parentNode

	if (!modifyStart && range.endOffset === 0) {
		do {
			while (anchor !== null && anchor.previousSibling === null) anchor = anchor.parentNode

			anchor = anchor?.previousSibling ?? null
		} while (anchor !== null && anchor.childNodes.length === 0)
	}

	const parent = anchor?.parentElement ?? null
	const layer = parent?.closest<HTMLElement>(".fo-pdf-text-layer") ?? null
	const end = layer === null ? undefined : selectionLayers.get(layer)

	if (anchor !== null && parent !== null && layer !== null && end !== undefined) {
		end.style.width = layer.style.width
		end.style.height = layer.style.height
		end.style.userSelect = "text"
		parent.insertBefore(end, modifyStart ? anchor : anchor.nextSibling)
	}

	previousRange = range.cloneRange()
}

function watchSelection(layer: HTMLElement, end: HTMLElement): () => void {
	const onPointerDown = (): void => {
		layer.classList.add("selecting")
	}

	layer.addEventListener("mousedown", onPointerDown)
	selectionLayers.set(layer, end)

	if (selectionListeners === null) {
		const listeners = new AbortController()
		const { signal } = listeners
		let pointerDown = false

		selectionListeners = listeners
		globalThis.document.addEventListener(
			"pointerdown",
			() => {
				pointerDown = true
			},
			{ signal }
		)
		globalThis.document.addEventListener(
			"pointerup",
			() => {
				pointerDown = false
				resetSelections()
			},
			{ signal }
		)
		window.addEventListener(
			"blur",
			() => {
				pointerDown = false
				resetSelections()
			},
			{ signal }
		)
		globalThis.document.addEventListener(
			"keyup",
			() => {
				if (!pointerDown) resetSelections()
			},
			{ signal }
		)
		globalThis.document.addEventListener("selectionchange", onSelectionChange, { signal })
	}

	return () => {
		layer.removeEventListener("mousedown", onPointerDown)
		layer.classList.remove("selecting")
		selectionLayers.delete(layer)

		if (selectionLayers.size === 0) {
			selectionListeners?.abort()
			selectionListeners = null
			previousRange = null
		}
	}
}

export function PdfPageColumn({
	pdfjs,
	document,
	scale,
	rotation,
	spread,
	layers,
	find,
	scrollerRef,
	registerPage,
	onNavigate,
	className,
	classNames,
	pageLabel,
	placeholder,
	allowLink,
	maxCanvasBytes,
	tabIndex,
	onClick,
	onAuxClick,
	overlay,
	sanitizeMathML
}: PdfPagesProps) {
	const total = document.numPages
	const [watcher] = useState(() => new PageWatcher())
	const [slots] = useState(() => new PageSlots())
	const pixelRatio = usePixelRatio()
	// Page 1, which sizes every page not read yet (pdf.js caches the page, so its own view reads it again free). A new
	// document's page 1 replaces the previous one's once read, so unread pages keep their size meanwhile.
	// Its size is read once, unscaled and unturned; null for a page 1 that could not be read (the unread pages keep the
	// default size).
	const [first, setFirst] = useState<{ readonly document: PdfDomDocument; readonly size: readonly [number, number] | null } | null>(null)
	const firstSize = first?.size ?? null
	const turned = rotation % 180 !== 0
	// The pages are watched once they have their size: laid out at the default size, more of them would sit near the
	// view for a moment, and each one that does reads its page (and starts rendering it) for good.
	const sized = first !== null
	const { matches, active, reveal } = find

	// Before paint, and before a host's own layout effects (a zoom keeping its anchor in place) read the boxes.
	useLayoutEffect(() => {
		slots.layout(total, scale, turned, firstSize)
	}, [slots, total, scale, turned, firstSize])

	// After the layout above, which fits the sizes to the new page count.
	useEffect(() => {
		slots.reread(document)
	}, [slots, document])

	// Mounted pages bring their own match into view; this one is on a page with no view yet.
	useEffect(() => {
		if (matches === null || active < 0) return

		slots.revealUnmounted(matches[active * PDF_FIND_INTS] ?? 0, reveal)
	}, [slots, matches, active, reveal])

	useEffect(() => {
		let live = true

		void document.getPage(1).then(
			page => {
				if (!live) return

				const base = page.getViewport({ scale: 1, rotation: pdfPageRotation(page.rotate, 0) })

				setFirst({ document, size: [base.width, base.height] })
			},
			() => {
				if (live) setFirst(previous => previous ?? { document, size: null })
			}
		)

		return () => {
			live = false
		}
	}, [document])

	useEffect(() => {
		const root = scrollerRef.current

		if (root === null || !sized) return

		watcher.attach(root)

		return () => {
			watcher.detach()
		}
	}, [watcher, scrollerRef, sized])

	const context: PageColumnContext = {
		pdfjs,
		document,
		total,
		scale,
		rotation,
		pixelRatio,
		layers,
		scrollerRef,
		find,
		watcher,
		slots,
		classNames,
		pageLabel,
		placeholder,
		allowLink,
		maxCanvasBytes: maxCanvasBytes ?? PDF_MAX_PAGE_CANVAS_BYTES,
		onNavigate,
		overlay,
		sanitizeMathML
	}
	// Depends on none of the scale, the turn or find: the compiled column keeps these elements across a zoom.
	const pageSlots: ReactNode[] = []

	for (let page = 1; page <= total; page++) {
		pageSlots.push(
			<PdfPageSlot
				key={page}
				page={page}
				total={total}
				watcher={watcher}
				slots={slots}
				registerPage={registerPage}
				pageClassName={classes("fo-pdf-page", classNames?.page)}
				pageLabel={pageLabel}
			/>
		)
	}

	return (
		<div
			ref={scrollerRef}
			className={classes("fo-pdf-scroller", className)}
			tabIndex={tabIndex}
			onClick={onClick}
			onAuxClick={onAuxClick}
		>
			<PageColumn value={context}>
				<div
					className={classes("fo-pdf-column", classNames?.column)}
					data-spread={spread === "none" ? undefined : spread}
				>
					{pageSlots}
				</div>
			</PageColumn>
		</div>
	)
}

interface PdfPageSlotProps {
	readonly page: number
	readonly total: number
	readonly watcher: PageWatcher
	readonly slots: PageSlots
	readonly registerPage: (page: number, element: HTMLElement | null) => void
	readonly pageClassName: string
	readonly pageLabel: (page: number, total: number) => string
}

// One page's wrapper, always there: sized by PageSlots, watched by the observers, and holding the page's view only
// while it is within the evict margin.
function PdfPageSlot({ page, total, watcher, slots, registerPage, pageClassName, pageLabel }: PdfPageSlotProps) {
	const wrapperRef = useRef<HTMLDivElement | null>(null)
	// Set the first time the page nears the view, never cleared: the gate that keeps a long document from
	// rendering every page at open. Page 1 starts open, so the first paint waits for no observer.
	const [near, setNear] = useState(page === 1)
	// Within the evict margin: the page view is mounted.
	const [inView, setInView] = useState(false)

	// A layout effect: the slot has its size before the first paint.
	useLayoutEffect(() => {
		const element = wrapperRef.current

		if (element === null) return

		registerPage(page, element)
		slots.attach(page, element)

		const open = (): void => {
			setNear(true)
		}
		let waiting: (() => void) | null = null
		const unwatch = watcher.watch(
			element,
			entry => {
				waiting?.()
				waiting = entry.isIntersecting ? watcher.afterFirstPaint(open) : null
			},
			entry => {
				setInView(entry.isIntersecting)
			},
			entry => {
				if (entry.isIntersecting) open()
			}
		)

		return () => {
			waiting?.()
			unwatch()
			slots.detach(page, element)
			registerPage(page, null)
		}
	}, [watcher, slots, page, registerPage])

	return (
		// Each page a labelled region ("Page 3 of 12"), its text layer what screen readers, selection and copy read.
		<div
			ref={wrapperRef}
			role="region"
			aria-label={pageLabel(page, total)}
			className={pageClassName}
			data-page={page}
			data-rendered="false"
		>
			{inView ? (
				<PdfPageView
					page={page}
					near={near}
					wrapperRef={wrapperRef}
				/>
			) : null}
		</div>
	)
}

function viewportPoint(point: readonly unknown[]): readonly [number, number] {
	const [x, y] = point

	return [typeof x === "number" ? x : 0, typeof y === "number" ? y : 0]
}

// pdf.js sizes the text layer from the page's unscaled box with these (round(down, var(--total-scale-factor) *
// <px>, var(--scale-round-x))); all three must be set or the declaration is invalid. The page's UserUnit is
// folded in, as the viewport the canvas and links use already carries it.
export function pdfTextLayerVars(scale: number, userUnit: number): CSSProperties {
	return { "--total-scale-factor": String(scale * userUnit), "--scale-round-x": "1px", "--scale-round-y": "1px" } as CSSProperties
}

interface PdfPageViewProps {
	readonly page: number
	// The render gate is open (see PdfPageSlot).
	readonly near: boolean
	// The slot this view is mounted in.
	readonly wrapperRef: RefObject<HTMLDivElement | null>
}

function PdfPageView({ page: pageNumber, near: nearView, wrapperRef }: PdfPageViewProps) {
	const column = use(PageColumn)

	if (column === null) throw new Error("PdfPageView outside PdfPageColumn")

	const {
		pdfjs,
		document,
		total,
		scale,
		rotation,
		pixelRatio,
		layers,
		scrollerRef,
		find,
		watcher,
		slots,
		classNames,
		pageLabel,
		placeholder,
		allowLink,
		maxCanvasBytes,
		onNavigate,
		overlay,
		sanitizeMathML
	} = column
	const [from, to] = find.matches === null ? [0, 0] : pageMatchRange(find.matches, pageNumber)
	const matches = from < to ? find.matches : null
	const active = find.active >= from && find.active < to ? find.active : -1
	const reveal = active >= 0 ? find.reveal : 0
	const canvasRef = useRef<HTMLCanvasElement | null>(null)
	// The part in view at full sharpness, over a canvas the byte cap rendered at a lower ratio (a page zoomed far in).
	const detailRef = useRef<HTMLCanvasElement | null>(null)
	const textRef = useRef<HTMLDivElement | null>(null)
	const layerRef = useRef<PdfTextLayer | null>(null)
	// The page last read, for its engine resources' release on unmount (the read's own cleanup runs on every new
	// document too, while the page is still shown).
	const readRef = useRef<PdfPageProxy<ReadableStream> | null>(null)
	// The document the page was last read from, for the text layer's struct tree lookups: not a dependency of that
	// effect, so an editor change that keeps this page's object keeps its text layer.
	const ownerRef = useRef<PdfDomDocument | null>(null)
	// The page the links were last asked of, and its document's page order.
	const linksFor = useRef<{ readonly page: PdfPageProxy<ReadableStream>; readonly pageOrder: number | undefined } | null>(null)
	// The page as last read, and the document it was read from: a new document's page replaces it once read, and
	// sizes the page meanwhile.
	const [loaded, setLoaded] = useState<{ readonly document: PdfDomDocument; readonly page: PdfPageProxy<ReadableStream> } | null>(null)
	// The page as last read. An engine may hand out the same page object for a new document (the editor's, after a change
	// elsewhere): what it painted stays current then.
	const proxy = loaded?.page ?? null
	// The page's structure tree is in its canvas: the canvas is then read, not hidden.
	const [structured, setStructured] = useState(false)
	// Read from the document shown (a page of the previous one only sizes and shows its bitmap until replaced).
	const fresh = loaded !== null && loaded.document === document
	// The page's box at this zoom and turn (the page as last read).
	const shownViewport = proxy?.getViewport({ scale, rotation: pdfPageRotation(proxy.rotate, rotation) })
	// The ratio the whole page's canvas is drawn at: the byte cap may keep it below the device pixel ratio.
	const ratio =
		shownViewport === undefined ? pixelRatio : pdfRenderRatio(shownViewport.width, shownViewport.height, pixelRatio, maxCanvasBytes)
	// The page, scale, turn, ratio and layer visibility the canvas was painted at, or null; a zoom, a turn, another
	// screen, a new page or a layer toggled makes it stale in the same render.
	const [paintedAt, setPaintedAt] = useState<{
		readonly page: PdfPageProxy<ReadableStream>
		readonly scale: number
		readonly rotation: number
		readonly ratio: number
		readonly layers: number
	} | null>(null)
	const layersEpoch = layers?.epoch ?? 0
	// Bumped when a text layer has rendered, for the find highlights.
	const [textEpoch, setTextEpoch] = useState(0)
	const [links, setLinks] = useState<readonly PageLink[]>([])
	const rendered =
		paintedAt !== null &&
		paintedAt.page === proxy &&
		paintedAt.scale === scale &&
		paintedAt.rotation === rotation &&
		paintedAt.ratio === ratio &&
		paintedAt.layers === layersEpoch
	// The canvas holds a bitmap at this turn: a zoom keeps it on screen, stretched to the new size, until the sharper
	// one replaces it. A turn does not (stretched across, it would be distorted).
	const painted = paintedAt !== null && paintedAt.rotation === rotation
	// Only the scale or the same page's ratio (the browser's zoom) went stale: steps may keep coming, so the render waits
	// for them to pause.
	const zoomed = painted && (paintedAt.scale !== scale || (paintedAt.page === proxy && paintedAt.ratio !== ratio))
	// The scale and turn a new text layer is laid out at; later changes reach it through update().
	const layoutRef = useRef({ scale, rotation })

	// Read once the page nears the view, not at open: pdf.js's worker answers one page read at a time, and N reads
	// queued at open would hold up the first paint (and fetch every page's data from a ranged source).
	useEffect(() => {
		if (!nearView) return

		let live = true

		void document.getPage(pageNumber).then(
			resolved => {
				if (live) {
					readRef.current = resolved
					ownerRef.current = document
					setLoaded({ document, page: resolved })
				}
			},
			() => {
				// A page that cannot be read stays a blank placeholder; the document opened, so the rest still shows.
			}
		)

		return () => {
			live = false
		}
	}, [document, pageNumber, nearView])

	// The slot takes the page's own size once read (the previous document's page's until the new one's is).
	useLayoutEffect(() => {
		if (proxy === null) return

		const base = proxy.getViewport({ scale: 1, rotation: pdfPageRotation(proxy.rotate, 0) })

		slots.read(pageNumber, base.width, base.height, proxy)
	}, [slots, pageNumber, proxy])

	// On the slot, which outlives this view: set before paint, and cleared as the view goes.
	useLayoutEffect(() => {
		const element = wrapperRef.current

		if (element === null) return

		element.dataset["rendered"] = String(rendered)

		return () => {
			element.dataset["rendered"] = "false"
		}
	}, [wrapperRef, rendered])

	useEffect(() => slots.mount(pageNumber), [slots, pageNumber])

	// The bitmap and the engine's resources are released when the view unmounts (the page left the evict margin, or
	// the viewer closed), not left to the collector: WebKit counts a detached canvas against its canvas budget until it
	// is reclaimed. Captured here, as refs are detached by the time a cleanup runs. pdf.js defers the page's cleanup
	// until a cancelled render settles; a re-entry fetches the operators again.
	useEffect(() => {
		const canvas = canvasRef.current

		return () => {
			if (canvas !== null) {
				canvas.width = 0
				canvas.height = 0
			}

			readRef.current?.cleanup()
		}
	}, [])

	useEffect(() => {
		const canvas = canvasRef.current

		if (proxy === null || !fresh || !nearView || canvas === null || rendered) return

		let cancelled = false
		let task: PdfRenderTask | null = null
		// While the canvas shows a stale bitmap the new one renders offscreen and is copied over in one step: sizing
		// the canvas itself would clear it for the whole render.
		let offscreen: HTMLCanvasElement | null = null

		const start = (): void => {
			const viewport = proxy.getViewport({ scale, rotation: pdfPageRotation(proxy.rotate, rotation) })
			const dims = pdfCanvasDims(viewport.width, viewport.height, ratio)
			const target = painted ? canvas.ownerDocument.createElement("canvas") : canvas

			if (target !== canvas) offscreen = target

			target.width = dims.bufferWidth
			target.height = dims.bufferHeight
			task = proxy.render({
				canvas: target,
				viewport,
				transform: pdfRenderTransform(ratio),
				...(layers === null ? {} : { optionalContentConfigPromise: layers.config })
			})
			task.promise.then(
				() => {
					if (cancelled) return

					if (target !== canvas) {
						canvas.width = dims.bufferWidth
						canvas.height = dims.bufferHeight
						canvas.getContext("2d")?.drawImage(target, 0, 0)
						target.width = 0
						target.height = 0
						offscreen = null
					}

					setPaintedAt({ page: proxy, scale, rotation, ratio, layers: layersEpoch })
					watcher.settled()
				},
				() => {
					// A cancelled render (scrolled away, zoomed) rejects too. A page that fails to render stays a
					// placeholder; the document opened, so the rest still shows. Only a render this effect cancelled keeps
					// the others waiting: a page in view takes its place.
					if (!cancelled) watcher.settled()
				}
			)
		}

		// A stale bitmap stays up while zoom steps keep coming; the render starts once they pause. A new page object (an
		// edit) renders at once: no steps follow it, and a burst of edits (a held arrow key) is paced by the engine's
		// answers, a render the next one cancels being cheaper than holding every edit back.
		const timer = zoomed ? setTimeout(start, PDF_ZOOM_RENDER_DELAY_MS) : null

		if (timer === null) start()

		return () => {
			cancelled = true

			if (timer !== null) clearTimeout(timer)

			task?.cancel()

			if (offscreen !== null) {
				offscreen.width = 0
				offscreen.height = 0
			}
		}
	}, [proxy, fresh, nearView, rendered, painted, zoomed, scale, rotation, ratio, layers, layersEpoch, watcher])

	// The byte cap keeps the whole page's canvas below the device pixel ratio: the part in view gets a detail canvas.
	const detailed = ratio < pixelRatio * 0.999

	// A page whose canvas the byte cap kept below the device pixel ratio gets the part in view (and a margin) drawn
	// again at full sharpness on a second canvas over it, redrawn once a scroll pauses with the view past that part.
	// Only after the whole page painted, and dropped at once on a zoom, a turn or a layer toggle (stale).
	useEffect(() => {
		const detail = detailRef.current
		const canvas = canvasRef.current
		const scroller = scrollerRef.current

		if (detail === null) return

		const release = (target: HTMLCanvasElement): void => {
			target.width = 0
			target.height = 0
		}

		const hide = (): void => {
			detail.hidden = true
			release(detail)
		}

		if (proxy === null || !fresh || !nearView || !rendered || canvas === null || scroller === null) {
			hide()

			return
		}

		const viewport = proxy.getViewport({ scale, rotation: pdfPageRotation(proxy.rotate, rotation) })

		const width = Math.floor(viewport.width)
		const height = Math.floor(viewport.height)
		let covered: PdfBox | null = null
		let task: PdfRenderTask | null = null
		let offscreen: HTMLCanvasElement | null = null
		let timer: ReturnType<typeof setTimeout> | null = null

		const draw = (): void => {
			timer = null

			const page = canvas.getBoundingClientRect()
			const view = scroller.getBoundingClientRect()
			const left = Math.max(0, view.left - page.left)
			const top = Math.max(0, view.top - page.top)
			const inView: PdfBox = {
				left,
				top,
				width: Math.min(width, view.right - page.left) - left,
				height: Math.min(height, view.bottom - page.top) - top
			}

			if (covered !== null && inView.width > 0 && inView.height > 0 && pdfBoxCovers(covered, inView)) return

			const region = pdfDetailRegion(width, height, inView, pixelRatio, maxCanvasBytes)

			task?.cancel()

			if (offscreen !== null) release(offscreen)

			if (region === null) {
				covered = null
				hide()

				return
			}

			const ratio = pdfRenderRatio(region.width, region.height, pixelRatio, maxCanvasBytes)
			const target = canvas.ownerDocument.createElement("canvas")

			// Sized before render: a renderer may read the canvas size synchronously, and resizing clears it.
			target.width = Math.floor(region.width * ratio)
			target.height = Math.floor(region.height * ratio)

			const own = proxy.render({
				canvas: target,
				viewport,
				transform: [ratio, 0, 0, ratio, -region.left * ratio, -region.top * ratio],
				...(layers === null ? {} : { optionalContentConfigPromise: layers.config })
			})

			offscreen = target
			task = own
			own.promise.then(
				() => {
					if (task !== own) return

					detail.width = target.width
					detail.height = target.height
					detail.getContext("2d")?.drawImage(target, 0, 0)
					release(target)
					offscreen = null
					detail.style.left = `${String(canvas.offsetLeft + region.left)}px`
					detail.style.top = `${String(canvas.offsetTop + region.top)}px`
					detail.style.width = `${String(region.width)}px`
					detail.style.height = `${String(region.height)}px`
					detail.hidden = false
					covered = region
				},
				() => {
					// Cancelled or failed: the whole page's canvas still shows.
				}
			)
		}

		const schedule = (): void => {
			if (timer !== null) clearTimeout(timer)

			timer = setTimeout(draw, PDF_ZOOM_RENDER_DELAY_MS)
		}

		scroller.addEventListener("scroll", schedule, { passive: true })
		window.addEventListener("resize", schedule)
		draw()

		return () => {
			scroller.removeEventListener("scroll", schedule)
			window.removeEventListener("resize", schedule)

			if (timer !== null) clearTimeout(timer)

			task?.cancel()
			task = null

			if (offscreen !== null) release(offscreen)

			hide()
		}
	}, [proxy, fresh, nearView, rendered, scale, rotation, layers, maxCanvasBytes, scrollerRef, detailed, pixelRatio])

	// Before the text layer's effect, which reads it.
	useEffect(() => {
		layoutRef.current = { scale, rotation }
	}, [scale, rotation])

	// Its own effect, not the canvas's: that one re-runs as soon as its render resolves (`rendered` changes), and a
	// text layer torn down there would be gone right after every paint. Built once while the page stays near the
	// view (a zoom or a turn re-lays out its spans below, without reading the text again); leaving the evict margin
	// unmounts the view, which tears it down.
	useEffect(() => {
		const container = textRef.current
		const canvas = canvasRef.current
		const owner = ownerRef.current

		if (proxy === null || owner === null || !nearView || container === null || canvas === null) return

		let layer: PdfTextLayer | null = null
		let tree: StructTree | null = null
		let unwatch: (() => void) | null = null
		let settled: Promise<void> = Promise.resolve()
		let cancelled = false

		// A tagged document's page streams its marked content (the spans its tree owns), after its tree is read; the
		// canvas renders meanwhile.
		const built = pageStructTree(owner, proxy).then(found => {
			if (cancelled) return

			const layout = layoutRef.current
			const viewport = proxy.getViewport({ scale: layout.scale, rotation: pdfPageRotation(proxy.rotate, layout.rotation) })
			const own = new pdfjs.TextLayer({
				textContentSource: proxy.streamTextContent(found === null ? undefined : { includeMarkedContent: true }),
				container,
				viewport
			})

			tree =
				found === null
					? null
					: buildStructTree(container.ownerDocument, found, {
							rawDims: viewport.rawDims as { readonly pageHeight: number; readonly pageX: number; readonly pageY: number },
							idPrefix: `${documentStructPrefix(owner)}${String(pageNumber)}-`,
							...(sanitizeMathML === undefined ? {} : { sanitizeMathML })
						})
			layer = own
			layerRef.current = own
			liveTextLayers.set(pdfjs.TextLayer, (liveTextLayers.get(pdfjs.TextLayer) ?? 0) + 1)
			settled = own.render().then(
				() => {
					if (layerRef.current !== own) return

					// pdf.js's selection aid (TextLayerBuilder): see watchSelection.
					const end = container.ownerDocument.createElement("div")

					end.className = "endOfContent"
					container.append(end)
					unwatch = watchSelection(container, end)

					if (tree !== null) {
						tree.applyToTextLayer(container)
						canvas.append(tree.root)
						setStructured(true)
					}

					setTextEpoch(epoch => epoch + 1)
				},
				() => {
					// The page stays readable, only not selectable.
				}
			)
		})

		return () => {
			cancelled = true

			if (tree !== null) {
				tree.root.remove()
				setStructured(false)
			}

			if (layer === null) return

			layer.cancel()
			layerRef.current = null
			unwatch?.()
			// render() appends as it streams and the constructor never clears, so a rebuild would stack spans.
			container.replaceChildren()

			const live = (liveTextLayers.get(pdfjs.TextLayer) ?? 1) - 1

			if (live > 0) {
				liveTextLayers.set(pdfjs.TextLayer, live)

				return
			}

			liveTextLayers.delete(pdfjs.TextLayer)
			// A layer built meanwhile (the next page in the same commit, a reopened viewer) keeps the canvases.
			void built
				.then(() => settled)
				.then(() => {
					if (!liveTextLayers.has(pdfjs.TextLayer)) pdfjs.TextLayer.cleanup()
				})
		}
	}, [pdfjs, proxy, pageNumber, nearView, sanitizeMathML])

	// A zoom or a turn updates the layer once the steps pause, as the canvas does: it records the scale and applies the
	// rotation; the spans follow --total-scale-factor throughout. The selection and the find highlights stay.
	useEffect(() => {
		if (proxy === null || layerRef.current === null) return

		const timer = setTimeout(() => {
			layerRef.current?.update({ viewport: proxy.getViewport({ scale, rotation: pdfPageRotation(proxy.rotate, rotation) }) })
		}, PDF_ZOOM_RENDER_DELAY_MS)

		return () => {
			clearTimeout(timer)
		}
	}, [proxy, scale, rotation])

	// Matches painted into the text layer; the active one is scrolled to when `reveal` asks.
	useEffect(() => {
		const layer = layerRef.current

		if (layer === null || matches === null || textEpoch === 0) return

		const painted = paintMatches(layer.textDivs, layer.textContentItemsStr, matches, from, to, active)

		if (slots.pendingReveal(reveal) && painted.selected !== null) {
			slots.takeReveal(reveal)
			painted.selected.scrollIntoView({ block: "center", inline: "nearest" })
		}

		return painted.restore
	}, [slots, textEpoch, matches, from, to, active, reveal])

	// The active match is on a page whose text is not there yet: bring the page into view, which renders it.
	useEffect(() => {
		if (!slots.pendingReveal(reveal) || (layerRef.current !== null && textEpoch > 0)) return

		wrapperRef.current?.scrollIntoView({ block: "start" })
	}, [slots, wrapperRef, reveal, textEpoch])

	// Fetched once per page read, when it first nears the view (one worker round trip per page read, not per page at
	// open), and again once the pages changed their order (the old ones stay until the new ones are there). Kept across
	// the view's unmounts: the round trip is paid already.
	useEffect(() => {
		if (loaded === null) return

		const { document: owner, page } = loaded
		const { pageOrder } = owner

		if (linksFor.current?.page === page && linksFor.current.pageOrder === pageOrder) return

		const asked = { page, pageOrder }

		linksFor.current = asked

		const cached = slots.cachedLinks(page, pageOrder, allowLink)

		if (cached !== undefined) {
			setLinks(cached)

			return
		}

		void page
			.getAnnotations({ intent: "display" })
			.then(async annotations => {
				const found = await Promise.all(
					pdfLinks(annotations, allowLink).map(async (link): Promise<PageLink | null> => {
						if (link.kind === "external") return link

						const target = await resolveDestination(owner, link.dest)

						return target === null ? null : { kind: "internal", rect: link.rect, to: target }
					})
				)

				// Another page or a newer order was asked meanwhile.
				if (linksFor.current !== asked) return

				const kept = found.filter(link => link !== null)

				slots.cacheLinks(page, pageOrder, allowLink, kept)
				setLinks(kept)
			})
			.catch(() => {
				// The page still shows, without its links.
			})
	}, [slots, loaded, allowLink])

	// The text layer and links follow the canvas: pdf.js turns the layer by the viewport's rotation (pdf.css). Sized by
	// the page as last read, the previous document's until the new one's is.
	const viewport = shownViewport

	return (
		<>
			{painted ? null : placeholder}
			{/* The CSS box follows every zoom step at once, so a stale bitmap stretches to the new size. */}
			<canvas
				ref={canvasRef}
				aria-hidden={structured ? undefined : "true"}
				className={classNames?.canvas?.(painted)}
				style={viewport === undefined ? undefined : { width: Math.floor(viewport.width), height: Math.floor(viewport.height) }}
			/>
			{detailed ? (
				<canvas
					ref={detailRef}
					aria-hidden="true"
					className="fo-pdf-detail"
					hidden
				/>
			) : null}
			<div
				ref={textRef}
				className={classes("fo-pdf-text-layer", classNames?.textLayer)}
				style={pdfTextLayerVars(scale, proxy?.userUnit ?? 1)}
			/>
			{/* After the text layer, which covers the page: links before it could not be clicked. On the canvas's
			gate: an anchor over an evicted page would be invisible yet focusable. */}
			{viewport !== undefined && nearView
				? // Keyed by their place in the page's list: a zoom or a turn moves the same elements, focus kept.
					links.map((link, index) => {
						const [x1, y1] = viewportPoint(viewport.convertToViewportPoint(link.rect[0], link.rect[1]))
						const [x2, y2] = viewportPoint(viewport.convertToViewportPoint(link.rect[2], link.rect[3]))
						const box = pdfBox(x1, y1, x2, y2)
						const style: CSSProperties = {
							left: box.left,
							top: box.top,
							width: box.width,
							height: box.height
						}

						return link.kind === "external" ? (
							<a
								key={index}
								href={link.url}
								target="_blank"
								rel="noreferrer"
								aria-label={link.url}
								className={classes("fo-pdf-link", classNames?.link)}
								style={style}
							/>
						) : (
							// No href: a middle click would open the host page itself in a new tab.
							<a
								key={index}
								role="link"
								tabIndex={0}
								aria-label={pageLabel(link.to.page, total)}
								className={classes("fo-pdf-link", classNames?.link)}
								style={style}
								onClick={event => {
									event.preventDefault()
									onNavigate(link.to)
								}}
								onKeyDown={event => {
									if (event.key === "Enter") {
										event.preventDefault()
										onNavigate(link.to)
									}
								}}
							/>
						)
					})
				: null}
			{/* Last: over the text layer and links. Kept mounted while a new document's page is read (the editor hands
			out a new document on every change): taking it down would drop the focus and the keys typed meanwhile in a
			form field. The page's viewport is the last one read until then. */}
			{overlay !== undefined && viewport !== undefined && nearView ? overlay(pageNumber, viewport) : null}
		</>
	)
}
