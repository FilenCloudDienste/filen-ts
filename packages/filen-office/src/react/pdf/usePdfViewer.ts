import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
	asOptionalContentConfig,
	pdfFitScale,
	pdfLayers,
	pdfPageInView,
	pdfPageRotation,
	pdfRotate,
	pdfStepPage,
	pdfStepZoomScale,
	pdfWheelZoomScale,
	pdfZoomPercent,
	clampPdfScale,
	PdfFinder,
	PDF_BASE_SCALE,
	PDF_FIND_INTS,
	PDF_FIND_LIMIT,
	type PdfDestination,
	type PdfFindResult,
	type PdfLayer,
	type PdfOptionalContentConfig,
	type PdfSpreadMode,
	type PdfViewerCommand,
	type PdfViewerState
} from "../../dom/pdf/index"
import type { Slicing } from "../../core/slicing"
import type { PdfPagesBinding, PdfPagesLayers } from "./pageColumn"
import type { PdfDomDocument } from "./types"

// The viewer over an open document: page tracking, navigation, zoom, rotation and find, driven by
// PdfViewerCommands.
// Render `<PdfPages {...viewer.pages} />` with it.

export interface PdfViewer {
	readonly state: PdfViewerState
	readonly dispatch: (command: PdfViewerCommand) => void
	readonly pages: PdfPagesBinding
	// The page to keep in place (a host laying the document out again): one a navigation is still scrolling to, else
	// the page in view. A smooth scroll passes through the pages between, which are not where the reader is going.
	readonly anchorPage: () => number
	// The document's text by page, as Find reads and keeps it (a new one per document).
	readonly finder: PdfFinder
}

interface FindState {
	readonly open: boolean
	readonly query: string
	readonly caseSensitive: boolean
	// The matches found so far (a search under way hands them over as it goes), null before the first.
	readonly result: PdfFindResult | null
	// The search of `query` finished: `result` holds every match.
	readonly complete: boolean
	// A revision of the document landed before the search completed. The search run again from page 1 hands over
	// fewer matches at first than `result` held, so its partial results are held back (they would leave `active` out
	// of their range), and its complete result maps the current match through searchedAgain.
	readonly revising: boolean
	readonly active: number
	// The page in view when the query was searched: the first match from it on becomes active.
	readonly from: number
	readonly reveal: number
}

const CLOSED: FindState = {
	open: false,
	query: "",
	caseSensitive: false,
	result: null,
	complete: false,
	revising: false,
	active: -1,
	from: 1,
	reveal: 0
}

// The find state with `result` (so far, or all of it once `complete`) for its query. The first match from the page
// the query was searched on becomes active once found; a current match (found before, or stepped to) stays, as
// later matches only add on after it. With none from that page on, a complete result starts at its first match.
function withFindResult(previous: FindState, result: PdfFindResult, complete: boolean): FindState {
	let active = previous.active

	if (active < 0) {
		for (let match = 0; match < result.matches.length / PDF_FIND_INTS; match++) {
			if ((result.matches[match * PDF_FIND_INTS] ?? 0) >= previous.from) {
				active = match

				break
			}
		}

		if (active < 0 && complete && result.matches.length > 0) active = 0
	}

	return { ...previous, result, complete, active, reveal: active === previous.active ? previous.reveal : previous.reveal + 1 }
}

// The find state with the complete `result` of its query searched again on a revision of the document: the current
// match stays current where it still is (else the next one after its place, else the last), and the view is not moved
// to it.
function searchedAgain(previous: FindState, result: PdfFindResult): FindState {
	const count = result.matches.length / PDF_FIND_INTS
	const was = previous.result?.matches
	let active = -1

	if (count > 0 && was !== undefined && previous.active >= 0) {
		const at = previous.active * PDF_FIND_INTS
		// Page, first item and offset in it, in match order.
		const place = [was[at] ?? 0, was[at + 1] ?? 0, was[at + 2] ?? 0]

		active = count - 1

		for (let match = 0; match < count; match++) {
			let order = 0

			for (let part = 0; part < 3 && order === 0; part++)
				order = (result.matches[match * PDF_FIND_INTS + part] ?? 0) - (place[part] ?? 0)

			if (order >= 0) {
				active = match

				break
			}
		}
	}

	return { ...previous, result, complete: true, revising: false, active }
}

// The search over the document's text gives the page a turn every slice.
const FIND_SLICING: Slicing = {
	pause: () =>
		new Promise(resolve => {
			setTimeout(resolve, 0)
		}),
	sliceMs: 8,
	now: () => performance.now()
}

interface Fit {
	// "auto": the opening zoom (pdfFitScale), shown as a custom percent.
	readonly mode: "fitWidth" | "fitPage" | "auto"
	// The page whose size is fitted (the one in view when asked).
	readonly page: number
}

const OPENING_FIT: Fit = { mode: "auto", page: 1 }

// How long a Next/Previous target stands as the page to step from after its scroll starts or last moved: a target
// that never becomes the page most in view (a last page shorter than the view) expires once the scroll stops.
const NAVIGATION_SETTLE_MS = 1000

// A point of the view (from the scroller's top-left) as fractions of the page under it, kept there across a zoom.
interface ZoomAnchor {
	readonly page: number
	readonly fx: number
	readonly fy: number
	readonly viewX: number
	readonly viewY: number
}

// The page under the point is the first ending below it (a binary search: O(log n) boxes read); a point in the
// gap above a page belongs to it, with a fraction just under 0. Null while the pages are not laid out.
function zoomAnchor(scroller: HTMLElement, elements: ReadonlyMap<number, HTMLElement>, viewX: number, viewY: number): ZoomAnchor | null {
	const view = scroller.getBoundingClientRect()
	const y = view.top + viewY
	let low = 1
	let high = elements.size

	while (low < high) {
		const middle = (low + high) >>> 1
		const box = elements.get(middle)?.getBoundingClientRect()

		if (box === undefined) return null

		if (box.bottom <= y) low = middle + 1
		else high = middle
	}

	const box = elements.get(low)?.getBoundingClientRect()

	if (box === undefined || box.width <= 0 || box.height <= 0) return null

	return { page: low, fx: (view.left + viewX - box.left) / box.width, fy: (y - box.top) / box.height, viewX, viewY }
}

function restoreAnchor(scroller: HTMLElement, element: HTMLElement, anchor: ZoomAnchor): void {
	const view = scroller.getBoundingClientRect()
	const box = element.getBoundingClientRect()

	scroller.scrollTop += box.top + anchor.fy * box.height - (view.top + anchor.viewY)
	scroller.scrollLeft += box.left + anchor.fx * box.width - (view.left + anchor.viewX)
}

function centreAnchor(scroller: HTMLElement, elements: ReadonlyMap<number, HTMLElement>): ZoomAnchor | null {
	return zoomAnchor(scroller, elements, scroller.clientWidth / 2, scroller.clientHeight / 2)
}

// How long after its last scroll event a scroll counts as over.
const SCROLL_SETTLE_MS = 150

// Pixel differences up to this are rounding, not a layout change.
const LAYOUT_SLACK_PX = 1

// Where a navigation puts the view: `page`'s top, or its point `x`/`y` (px from the page's top-left at the current zoom
// and turn); or an `edge` of the document, which the browser scrolls to for the Home and End keys. Pages take their own
// size as the scroll nears them, which moves the target, so it stands until the reader scrolls or the view is laid out
// anew.
interface Landing {
	readonly page: number
	readonly x: number | null
	readonly y: number | null
	readonly edge?: "start" | "end"
	// The scroll position last aimed at, and the one the scroll came to rest at (null while it runs).
	aimed: number
	rest: number | null
}

function edgeTop(scroller: HTMLElement, edge: "start" | "end"): number {
	return edge === "start" ? 0 : scroller.scrollHeight - scroller.clientHeight
}

function landingOptions(
	scroller: HTMLElement,
	element: HTMLElement,
	{ x, y }: Pick<Landing, "x" | "y">
): ScrollToOptions & { top: number } {
	const box = element.getBoundingClientRect()
	const view = scroller.getBoundingClientRect()
	const options: ScrollToOptions & { top: number } = {
		top: box.top - view.top - scroller.clientTop + scroller.scrollTop + (y === null ? 0 : element.clientTop + y)
	}

	// Across only when the page is wider than the view: a narrower one stays where the layout centres it.
	if (x !== null && box.width > scroller.clientWidth) {
		options.left = box.left - view.left - scroller.clientLeft + scroller.scrollLeft + element.clientLeft + x
	}

	return options
}

// The fit with `page` as the page fitted, where whole pages are shown; any other zoom stays.
function fitToPage(fit: Fit | null, page: number): Fit | null {
	return fit?.mode === "fitPage" && fit.page !== page ? { mode: "fitPage", page } : fit
}

// The document's layers as read, with the config the pages render with (toggled in place).
interface LayerState {
	readonly document: PdfDomDocument
	readonly config: PdfOptionalContentConfig
	readonly binding: PdfPagesLayers
	readonly rows: readonly PdfLayer[]
}

// The view a presentation replaces, put back when it ends.
interface SavedView {
	readonly scale: number
	readonly fit: Fit | null
	readonly spread: PdfSpreadMode
}

function editableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false

	return (
		target instanceof HTMLInputElement ||
		target instanceof HTMLTextAreaElement ||
		target instanceof HTMLSelectElement ||
		target.isContentEditable
	)
}

// Controls that act on Space themselves: buttons and ARIA widgets of those roles.
const SPACE_ACTIVATABLE =
	'button, summary, [role="button"], [role="checkbox"], [role="radio"], [role="switch"], [role="menuitem"], [role="tab"]'

// Controls that act on Enter themselves: the above plus links, which ignore Space.
const ENTER_ACTIVATABLE = `a[href], [role="link"], ${SPACE_ACTIVATABLE}`

function activatableTarget(event: KeyboardEvent, within: Element): boolean {
	const target = event.target

	if (!(target instanceof Element)) return false

	const selector = event.key === "Enter" ? ENTER_ACTIVATABLE : event.key === " " ? SPACE_ACTIVATABLE : null

	if (selector === null) return false

	const control = target.closest(selector)

	return control !== null && within.contains(control)
}

// The keys that step a presentation; Escape leaves full screen itself.
function presentationStep(event: KeyboardEvent): "next" | "previous" | "first" | "last" | null {
	if (event.ctrlKey || event.metaKey || event.altKey) return null

	switch (event.key) {
		case "ArrowRight":
		case "ArrowDown":
		case "PageDown":
		case "Enter":
			return "next"
		case " ":
			return event.shiftKey ? "previous" : "next"
		case "ArrowLeft":
		case "ArrowUp":
		case "PageUp":
		case "Backspace":
			return "previous"
		case "Home":
			return "first"
		case "End":
			return "last"
		default:
			return null
	}
}

function reducedMotion(): boolean {
	return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function usePdfViewer(document: PdfDomDocument): PdfViewer {
	const scrollerRef = useRef<HTMLDivElement | null>(null)
	const elements = useRef(new Map<number, HTMLElement>())
	const [page, setPage] = useState(1)
	const [scale, setScale] = useState(PDF_BASE_SCALE)
	// A document opens fitted to the view (narrow views) or at 100 %.
	const [fit, setFit] = useState<Fit | null>(OPENING_FIT)
	const [rotation, setRotation] = useState(0)
	const [spread, setSpread] = useState<PdfSpreadMode>("none")
	const [presenting, setPresenting] = useState(false)
	const [layers, setLayers] = useState<LayerState | null>(null)
	// The visibility the reader chose per layer id, put on the config of a document opened again (a reopen, the same
	// file's groups).
	const chosenLayers = useRef(new Map<string, boolean>())
	const savedView = useRef<SavedView | null>(null)
	// The view as last rendered, for listeners and observers registered once.
	const viewRef = useRef<SavedView & { readonly page: number }>({ scale: PDF_BASE_SCALE, fit: OPENING_FIT, spread: "none", page: 1 })
	// The latest page step, for the presentation's key listener.
	const presentStepRef = useRef<(step: "next" | "previous" | "first" | "last") => void>(() => undefined)
	// The page brought back to its start once a turn has laid the pages out again.
	const keepRef = useRef<number | null>(null)
	// The point a zoom keeps in place (the pointer's for Ctrl+wheel, else the view's centre). Written by every
	// scale change, so a zoom that changed nothing leaves no stale anchor for the next.
	const anchorRef = useRef<ZoomAnchor | null>(null)
	// The last Next/Previous/go-to target while its scroll runs: the next step counts from it, not from the page
	// most in view, which lags a smooth scroll. Each scroll event while it stands pushes `until` on.
	const pendingRef = useRef<{ readonly page: number; until: number } | null>(null)
	// The last navigation's target, aimed at again when page sizes move it.
	const landingRef = useRef<Landing | null>(null)
	// Runs out once the scroll under way is over.
	const settlingRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	// The page in view, its top in the scrolled content and the scroll position, as last measured: how far a size change
	// above moves the page is what the scroll position is corrected by.
	const placeRef = useRef<{ readonly page: number; readonly top: number; readonly scrolled: number } | null>(null)
	// Bumped by every navigation, so a destination whose page loads late does not override a newer one.
	const navigation = useRef(0)
	const [find, setFind] = useState<FindState>(CLOSED)
	const [finder, setFinder] = useState(() => ({ document, finder: new PdfFinder(document, FIND_SLICING) }))
	const pageCount = document.numPages
	const searching = find.open && find.query.length > 0 ? find.query : null
	const caseSensitive = find.caseSensitive

	// A new document is searched afresh: nothing of the old one's matches (nor the current one) carries over. A revision
	// of the same one (an edit) keeps the text of the pages it left alone, and its matches and current match until the
	// search run again on it completes (searchedAgain).
	if (finder.document !== document) {
		setFinder({ document, finder: finder.finder.revise(document) })

		if (document.revises?.(finder.document) !== true)
			setFind(previous => ({
				...previous,
				result: null,
				complete: false,
				revising: false,
				active: -1,
				from: Math.min(page, document.numPages)
			}))
		else setFind(previous => (previous.complete || previous.revising ? previous : { ...previous, revising: true }))
	}

	// Ctrl/Cmd+wheel zooms: a native, non-passive listener, as React's wheel handler is passive and could not stop
	// the browser's own page zoom. A plain wheel scrolls.
	useEffect(() => {
		const scroller = scrollerRef.current

		if (scroller === null) return

		// The user scrolling takes over from a pending Next/Previous target.
		const takeOver = (): void => {
			pendingRef.current = null
			landingRef.current = null
		}

		// A key in the view that the host's keymap left to the browser (it prevents the ones it takes) scrolls natively.
		// On the window in the bubble phase, so it runs after the keymap: a Next key keeps stepping from its target.
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.defaultPrevented || !(event.target instanceof Node) || !scroller.contains(event.target)) return

			takeOver()

			const edge = event.key === "Home" ? "start" : event.key === "End" ? "end" : null

			if (edge === null || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || editableTarget(event.target)) return

			const aimed = edgeTop(scroller, edge)
			const there = Math.abs(aimed - scroller.scrollTop) <= LAYOUT_SLACK_PX

			landingRef.current = { page: 1, x: null, y: null, edge, aimed, rest: there ? scroller.scrollTop : null }
		}

		const onWheel = (event: WheelEvent): void => {
			if (!event.ctrlKey && !event.metaKey) {
				takeOver()

				return
			}

			event.preventDefault()

			const view = scroller.getBoundingClientRect()

			keepRef.current = null
			// Read before the commit, so several wheel steps in one frame all measure the same layout.
			anchorRef.current = zoomAnchor(scroller, elements.current, event.clientX - view.left, event.clientY - view.top)
			setFit(null)
			setScale(previous => pdfWheelZoomScale(previous, event.deltaY))
		}

		scroller.addEventListener("wheel", onWheel, { passive: false })
		scroller.addEventListener("pointerdown", takeOver, { passive: true })
		window.addEventListener("keydown", onKeyDown)

		return () => {
			scroller.removeEventListener("wheel", onWheel)
			scroller.removeEventListener("pointerdown", takeOver)
			window.removeEventListener("keydown", onKeyDown)
		}
	}, [])

	// The page shown is the one taking the most of the view, measured from the page boxes once a frame after a
	// scroll or a layout change (a zoom, a turn, a page's size arriving), not from margin-inflated observer ratios.
	useEffect(() => {
		const scroller = scrollerRef.current

		if (scroller === null) return

		let frame = 0

		const topOf = (target: number): number | null => {
			const element = elements.current.get(target)

			return element === undefined ? null : landingOptions(scroller, element, { x: null, y: null }).top
		}

		const targetOf = (landing: Landing): (ScrollToOptions & { readonly top: number }) | null => {
			if (landing.edge !== undefined) return { top: edgeTop(scroller, landing.edge) }

			const element = elements.current.get(landing.page)

			return element === undefined ? null : landingOptions(scroller, element, landing)
		}

		// Goes to the standing target again if the layout has moved it away from `from`.
		const aim = (landing: Landing, from: number, smooth: boolean): void => {
			const options = targetOf(landing)

			if (options !== null && Math.abs(options.top - from) > LAYOUT_SLACK_PX) {
				landing.aimed = options.top
				scroller.scrollTo({ ...options, behavior: smooth ? "smooth" : "auto" })

				if (smooth) {
					settle()

					return
				}
			}

			landing.rest = scroller.scrollTop
		}

		// The scroll stopped. A smooth one ends where its target was as it started (aiming again meanwhile would start it
		// over in Chromium), so it goes on to where the target is now: at once when that is more than a view away.
		const settled = (): void => {
			const landing = landingRef.current
			const shown = placeRef.current?.page

			if (savedView.current !== null) {
				if (shown !== undefined) setFit(previous => fitToPage(previous, shown))
			} else if (landing?.rest === null) {
				const left = Math.abs((targetOf(landing)?.top ?? 0) - scroller.scrollTop)

				// The browser may have aimed at an edge after the last change.
				aim(
					landing,
					landing.edge === undefined ? landing.aimed : scroller.scrollTop,
					left <= scroller.clientHeight && !reducedMotion()
				)
			}
		}

		const settle = (): void => {
			clearTimeout(settlingRef.current)
			settlingRef.current = setTimeout(settled, SCROLL_SETTLE_MS)
		}

		// Where the view goes once the page in it moved by `shift`, last measured at the scroll position `last`. A document
		// grown shorter than the view was scrolled to has already moved it up to the new end, which must not count twice;
		// one that was scrolling down to the end stays there.
		const follow = (last: number, shift: number): number => {
			const now = scroller.scrollTop

			if (now < scroller.scrollHeight - scroller.clientHeight - LAYOUT_SLACK_PX) return now + shift

			return now > last + LAYOUT_SLACK_PX ? now : last + shift
		}

		// Pages laid out at page 1's size take their own once read. The view stays on the target it was sent to, else on
		// the page in view, wherever the pages above have moved it. A presentation's pages snap to the screen by themselves.
		const correct = (resized: boolean): void => {
			const landing = landingRef.current
			const place = placeRef.current

			if (savedView.current !== null) return

			const top = place === null ? null : topOf(place.page)

			// A view at the document's start stays there.
			if (landing === null && place !== null && top !== null && scroller.scrollTop > 0) {
				const shift = top - place.top

				if (Math.abs(shift) > LAYOUT_SLACK_PX) scroller.scrollTop = follow(place.scrolled, shift)
			}

			// Counted once, whichever way the view follows.
			if (place !== null && top !== null) placeRef.current = { page: place.page, top, scrolled: scroller.scrollTop }

			if (landing !== null && resized) {
				if (landing.rest === null) settle()
				else aim(landing, scroller.scrollTop, false)
			}
		}

		const measure = (): void => {
			frame = 0
			correct(false)

			const view = scroller.getBoundingClientRect()
			const visible = pdfPageInView(
				elements.current.size,
				target => {
					const box = elements.current.get(target)?.getBoundingClientRect()

					return box === undefined ? null : [box.top, box.bottom]
				},
				view.top,
				view.bottom
			)

			const top = visible === null ? null : topOf(visible)

			placeRef.current = visible === null || top === null ? null : { page: visible, top, scrolled: scroller.scrollTop }

			if (visible === null) return

			if (pendingRef.current?.page === visible) pendingRef.current = null

			setPage(visible)
		}

		const schedule = (): void => {
			if (frame === 0) frame = requestAnimationFrame(measure)
		}

		// A scroll keeps a standing target alive; one after it expired drops it for good.
		const onScroll = (): void => {
			const pending = pendingRef.current
			const rest = landingRef.current?.rest ?? null

			// Scrolled away from where the target was reached (to a match, a field).
			if (rest !== null && Math.abs(scroller.scrollTop - rest) > LAYOUT_SLACK_PX) landingRef.current = null

			if (pending !== null) {
				const now = performance.now()

				if (now < pending.until) pending.until = now + NAVIGATION_SETTLE_MS
				else pendingRef.current = null
			}

			settle()
			schedule()
		}

		// At once, not in the next frame: the shifted view is never painted.
		const onResize = (): void => {
			correct(true)
			schedule()
		}

		scroller.addEventListener("scroll", onScroll, { passive: true })

		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null

		observer?.observe(scroller)

		if (scroller.firstElementChild !== null) observer?.observe(scroller.firstElementChild)

		schedule()

		return () => {
			scroller.removeEventListener("scroll", onScroll)
			observer?.disconnect()
			cancelAnimationFrame(frame)
			clearTimeout(settlingRef.current)
		}
	}, [])

	// A newer query (or closing) aborts the search under way.
	useEffect(() => {
		if (searching === null) return

		const signal = { aborted: false }
		const current = finder.finder

		const forQuery = (previous: FindState): boolean =>
			previous.open && previous.query === searching && previous.caseSensitive === caseSensitive

		void current
			.search(searching, caseSensitive, signal, PDF_FIND_LIMIT, partial => {
				if (signal.aborted) return

				setFind(previous =>
					forQuery(previous) && !previous.complete && !previous.revising ? withFindResult(previous, partial, false) : previous
				)
			})
			.then(result => {
				if (result === null || signal.aborted) return

				// A query whose search had completed (or had a current match when the revision landed) is being searched
				// again on a revision of the document.
				setFind(previous =>
					!forQuery(previous)
						? previous
						: previous.complete || (previous.revising && previous.active >= 0)
							? searchedAgain(previous, result)
							: withFindResult({ ...previous, revising: false }, result, true)
				)
			})

		return () => {
			signal.aborted = true
		}
	}, [finder, searching, caseSensitive])

	// A fitted zoom follows the view's size and the turn: the fitted page's size is read once per fit, and a
	// ResizeObserver refits from it.
	useEffect(() => {
		const scroller = scrollerRef.current

		if (fit === null || scroller === null) return

		let live = true
		let size: { width: number; height: number } | null = null

		const apply = (): void => {
			const fitted = size

			if (live && fitted !== null) {
				const current = viewRef.current.scale
				const next = pdfFitScale(
					fit.mode,
					fitted.width,
					fitted.height,
					scroller.clientWidth,
					scroller.clientHeight,
					current,
					spread === "none" ? 1 : 2
				)

				// The view's centre stays put, unless the view is at the document's start (opening, or a fit there). A
				// presentation stays on the page fitted.
				anchorRef.current = scroller.scrollTop > 0 || scroller.scrollLeft > 0 ? centreAnchor(scroller, elements.current) : null

				if (savedView.current !== null && fit.mode === "fitPage" && next !== current) keepRef.current = fit.page

				setScale(next)
			}
		}

		document.getPage(fit.page).then(
			proxy => {
				const viewport = proxy.getViewport({ scale: 1, rotation: pdfPageRotation(proxy.rotate, rotation) })

				size = { width: viewport.width, height: viewport.height }
				apply()
			},
			() => {
				// An unreadable page leaves the zoom as it is.
			}
		)

		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(apply) : null

		observer?.observe(scroller)

		return () => {
			live = false
			observer?.disconnect()
		}
	}, [document, fit, rotation, spread])

	// The document's optional content groups, read once per document; a document without any (or an engine without
	// optional content) shows no layers. The config is pdf.js's default visibility with the reader's choices put back:
	// untouched, pages painted before it was read stay current (epoch 0).
	useEffect(() => {
		const reading = document.getOptionalContentConfig?.()

		if (reading === undefined) return

		let live = true

		reading.then(
			value => {
				const config = asOptionalContentConfig(value)

				if (!live || config === null) return

				let changed = false

				for (const [id, visible] of chosenLayers.current) {
					if (config.getGroup(id) !== null) {
						config.setVisibility(id, visible, false)
						changed = true
					}
				}

				const rows = pdfLayers(config)

				if (rows.length === 0) return

				setLayers({ document, config, binding: { config: Promise.resolve(config), epoch: changed ? 1 : 0 }, rows })
			},
			() => {
				// Unreadable optional content: the pages keep the document's own visibility.
			}
		)

		return () => {
			live = false
		}
	}, [document])

	useLayoutEffect(() => {
		viewRef.current = { scale, fit, spread, page }
	})

	// Full screen on the page scroller is a presentation: one page at a time fitted to the screen (pdf.css), single
	// pages. Leaving full screen (Escape, the browser's own controls) puts the view back as it was.
	useEffect(() => {
		const scroller = scrollerRef.current

		if (scroller === null) return

		const onChange = (): void => {
			const now = globalThis.document.fullscreenElement === scroller
			const current = viewRef.current

			if (now && savedView.current === null) {
				savedView.current = { scale: current.scale, fit: current.fit, spread: current.spread }
				keepRef.current = current.page
				anchorRef.current = null
				setSpread("none")
				setFit({ mode: "fitPage", page: current.page })
				setPresenting(true)
				scroller.focus({ preventScroll: true })
			} else if (!now && savedView.current !== null) {
				const saved = savedView.current

				savedView.current = null
				keepRef.current = current.page
				anchorRef.current = null
				setSpread(saved.spread)
				setScale(saved.scale)
				setFit(saved.fit === null ? null : { mode: saved.fit.mode, page: current.page })
				setPresenting(false)
			}
		}

		globalThis.document.addEventListener("fullscreenchange", onChange)

		return () => {
			globalThis.document.removeEventListener("fullscreenchange", onChange)
		}
	}, [])

	// A presentation's keys, on the scroller (focused as it starts) ahead of a host's keymap, which they never reach.
	useEffect(() => {
		const scroller = scrollerRef.current

		if (!presenting || scroller === null) return

		const onKeyDown = (event: KeyboardEvent): void => {
			// A form field's own keys (an overlay's inputs sit inside the scroller) edit it.
			if (editableTarget(event.target)) return

			const step = presentationStep(event)

			if (step === null) return

			// A focused control activates on its own key (its handler sits above the scroller).
			if (activatableTarget(event, scroller)) return

			event.preventDefault()
			event.stopPropagation()
			presentStepRef.current(step)
		}

		scroller.addEventListener("keydown", onKeyDown)

		return () => {
			scroller.removeEventListener("keydown", onKeyDown)
		}
	}, [presenting])

	// The target of a scroll just started.
	const stand = (element: HTMLElement, target: Pick<Landing, "page" | "x" | "y">, behavior: ScrollBehavior): void => {
		const scroller = scrollerRef.current

		// The end of an earlier scroll is not this one's, which has yet to move the view.
		clearTimeout(settlingRef.current)

		if (scroller === null || presenting) return

		const aimed = landingOptions(scroller, element, target).top
		const there = behavior === "auto" || Math.abs(aimed - scroller.scrollTop) <= LAYOUT_SLACK_PX

		landingRef.current = { ...target, aimed, rest: there ? scroller.scrollTop : null }
	}

	// `left`/`top` (PDF user space) put a destination's point at the view's top-left corner; without `top` the
	// page's top goes there. The point needs the page's viewport, read only now: a newer navigation while it
	// loads wins.
	const goToPage = (target: number, smooth: boolean, left: number | null = null, top: number | null = null): void => {
		const clamped = Math.min(Math.max(1, Math.round(target)), pageCount)
		const sequence = ++navigation.current
		const element = elements.current.get(clamped)
		// While presenting at once: the browser would snap the page before it takes its size, and not again after.
		const behavior: ScrollBehavior = smooth && !presenting && !reducedMotion() ? "smooth" : "auto"

		landingRef.current = null

		if (element === undefined) return

		pendingRef.current = { page: clamped, until: performance.now() + NAVIGATION_SETTLE_MS }

		// The fitted page follows the page shown, and shows whole: a point of it has nowhere to go.
		if (presenting) setFit(previous => fitToPage(previous, clamped))

		const scrollToPage = (): void => {
			element.scrollIntoView({ behavior, block: "start" })
			stand(element, { page: clamped, x: null, y: null }, behavior)
		}

		if (top === null || (presenting && fit?.mode === "fitPage")) {
			scrollToPage()

			return
		}

		const at = scale
		const turn = rotation

		document.getPage(clamped).then(
			proxy => {
				const scroller = scrollerRef.current

				if (navigation.current !== sequence || scroller === null) return

				// The scroll starts only now: the target stands from here, not from the click.
				pendingRef.current = { page: clamped, until: performance.now() + NAVIGATION_SETTLE_MS }

				const [x, y] = proxy
					.getViewport({ scale: at, rotation: pdfPageRotation(proxy.rotate, turn) })
					.convertToViewportPoint(left ?? 0, top)
				const target = { page: clamped, x: left !== null && typeof x === "number" ? x : null, y: typeof y === "number" ? y : 0 }

				scroller.scrollTo({ ...landingOptions(scroller, element, target), behavior })
				stand(element, target, behavior)
			},
			() => {
				// An unreadable page is still a page to go to.
				if (navigation.current !== sequence) return

				pendingRef.current = { page: clamped, until: performance.now() + NAVIGATION_SETTLE_MS }
				scrollToPage()
			}
		)
	}

	// Before paint, once the pages are laid out at the new scale or turn: a turn brings the page in view back to
	// its start, a zoom puts its anchor back where it was in the view. Full screen lays the pages out differently even
	// at the same scale, so entering and leaving it bring the page back too.
	useLayoutEffect(() => {
		const keep = keepRef.current
		const anchor = anchorRef.current
		const scroller = scrollerRef.current

		keepRef.current = null
		anchorRef.current = null
		landingRef.current = null
		placeRef.current = null

		if (keep !== null) {
			elements.current.get(keep)?.scrollIntoView({ block: "start" })

			return
		}

		const element = anchor === null ? undefined : elements.current.get(anchor.page)

		if (anchor !== null && element !== undefined && scroller !== null) restoreAnchor(scroller, element, anchor)
	}, [scale, rotation, spread, presenting])

	// The column scrolls to a match by itself.
	useEffect(() => {
		landingRef.current = null
	}, [find.reveal])

	const shownPage = Math.min(page, pageCount)

	// The page a Next/Previous steps from: the target still scrolling into view, else the page in view.
	const stepFrom = (): number => {
		const pending = pendingRef.current

		return pending !== null && performance.now() < pending.until ? pending.page : page
	}

	useEffect(() => {
		presentStepRef.current = step => {
			switch (step) {
				case "next":
					goToPage(pdfStepPage(stepFrom(), 1, "none", pageCount), false)
					break
				case "previous":
					goToPage(pdfStepPage(stepFrom(), -1, "none", pageCount), false)
					break
				case "first":
					goToPage(1, false)
					break
				case "last":
					goToPage(pageCount, false)
					break
			}
		}
	})

	// Every scale change records where the view's centre is, so the zoom keeps it there.
	const anchorCentre = (): void => {
		const scroller = scrollerRef.current

		keepRef.current = null
		anchorRef.current = scroller === null ? null : centreAnchor(scroller, elements.current)
	}

	const dispatch = (command: PdfViewerCommand): void => {
		switch (command.type) {
			case "page.previous":
				goToPage(pdfStepPage(stepFrom(), -1, spread, pageCount), true)
				break
			case "page.next":
				goToPage(pdfStepPage(stepFrom(), 1, spread, pageCount), true)
				break
			case "page.first":
				goToPage(1, false)
				break
			case "page.last":
				goToPage(pageCount, false)
				break
			case "page.goto":
				goToPage(command.page, command.instant !== true, command.left ?? null, command.top ?? null)
				break
			case "zoom.in":
				anchorCentre()
				setFit(null)
				setScale(previous => pdfStepZoomScale(previous, 1))
				break
			case "zoom.out":
				anchorCentre()
				setFit(null)
				setScale(previous => pdfStepZoomScale(previous, -1))
				break
			case "zoom.set":
				anchorCentre()
				setFit(null)
				setScale(clampPdfScale(command.scale))
				break
			case "zoom.by":
				anchorCentre()
				setFit(null)
				setScale(previous => clampPdfScale(previous + command.delta))
				break
			case "zoom.fitWidth":
			case "zoom.fitPage":
				// The fit's own effect anchors the view's centre once it knows the scale.
				setFit({ mode: command.type === "zoom.fitWidth" ? "fitWidth" : "fitPage", page: shownPage })
				break
			case "rotate.clockwise":
			case "rotate.counterClockwise":
				keepRef.current = shownPage
				anchorRef.current = null
				setRotation(previous => pdfRotate(previous, command.type === "rotate.clockwise" ? 1 : -1))
				break
			case "view.spread":
				if (command.mode === spread || presenting) break

				keepRef.current = shownPage
				anchorRef.current = null
				setSpread(command.mode)
				break
			case "view.presentation": {
				const scroller = scrollerRef.current

				if (scroller === null || presenting || typeof scroller.requestFullscreen !== "function") break

				scroller.requestFullscreen().catch(() => {
					// Refused (no user gesture, a frame without the permission): the view stays as it is.
				})
				break
			}
			case "layer.toggle": {
				const shown = layers?.document === document ? layers : null
				const row = shown?.rows.find(entry => entry.id === command.id)

				if (shown === null || row === undefined) break

				shown.config.setVisibility(command.id, !row.visible)

				// A radio-button group may have turned others off: every row's state is the reader's choice now.
				const rows = pdfLayers(shown.config)

				for (const entry of rows) if (entry.id !== null) chosenLayers.current.set(entry.id, entry.visible)

				setLayers({ ...shown, rows, binding: { config: shown.binding.config, epoch: shown.binding.epoch + 1 } })
				break
			}
			case "find.open":
				setFind(previous =>
					previous.open ? previous : { ...CLOSED, open: true, caseSensitive: previous.caseSensitive, reveal: previous.reveal }
				)
				break
			case "find.close":
				setFind(previous => ({ ...CLOSED, caseSensitive: previous.caseSensitive, reveal: previous.reveal }))
				break
			case "find.query": {
				const nextCase = command.caseSensitive ?? find.caseSensitive

				if (command.query === find.query && nextCase === find.caseSensitive && find.open) break

				setFind(previous => ({
					...previous,
					open: true,
					query: command.query,
					caseSensitive: nextCase,
					result: null,
					complete: false,
					revising: false,
					active: -1,
					from: page
				}))
				break
			}
			case "find.next":
			case "find.previous": {
				const step = command.type === "find.next" ? 1 : -1

				setFind(previous => {
					const count = previous.result === null ? 0 : previous.result.matches.length / PDF_FIND_INTS

					if (count === 0) return previous

					// None current yet while the search runs: every match so far is before the page searched from. Previous
					// takes the last of them, the nearest earlier one; Next waits, so the next result still picks the first
					// match from that page. Wrapping waits for the complete result; until then a step stops at either end.
					if (previous.active < 0 && !previous.complete && step > 0) return previous

					const active =
						previous.active < 0
							? step > 0
								? 0
								: count - 1
							: previous.complete
								? (previous.active + step + count) % count
								: Math.min(Math.max(previous.active + step, 0), count - 1)

					return { ...previous, active, reveal: previous.reveal + 1 }
				})
				break
			}
		}
	}

	const registerPage = (registered: number, element: HTMLElement | null): void => {
		if (element === null) elements.current.delete(registered)
		else elements.current.set(registered, element)
	}

	const onNavigate = (to: PdfDestination): void => {
		goToPage(to.page, false, to.left, to.top)
	}

	const count = find.result === null ? 0 : find.result.matches.length / PDF_FIND_INTS
	const shownLayers = layers?.document === document ? layers : null
	const state: PdfViewerState = {
		page: shownPage,
		pageCount,
		scale,
		zoom: pdfZoomPercent(scale),
		zoomMode: fit === null || fit.mode === "auto" ? "custom" : fit.mode,
		rotation,
		spread,
		presenting,
		layers: shownLayers?.rows ?? [],
		find: {
			open: find.open,
			query: find.query,
			caseSensitive: find.caseSensitive,
			done: find.query.length === 0 || find.complete,
			count,
			capped: find.result?.capped ?? false,
			active: find.active
		}
	}

	return {
		state,
		dispatch,
		anchorPage: stepFrom,
		finder: finder.finder,
		pages: {
			document,
			scale,
			rotation,
			spread,
			layers: shownLayers?.binding ?? null,
			find: { matches: find.open ? (find.result?.matches ?? null) : null, active: find.active, reveal: find.reveal },
			scrollerRef,
			registerPage,
			onNavigate
		}
	}
}
