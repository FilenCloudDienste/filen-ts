import {
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type Ref
} from "react"
import { Region } from "../../core/docx/layout/index"
import { selectedDrawingPositions } from "../../core/docx/objects/group"
import type { CaretBox, DocxKeyBindings, HitResult, ObjectHit, ObjectHitKind, PagedEditor } from "../../core/docx/paged/index"
import type { PastedContent } from "./edit/clipboard"
import { DOCX_READING_LABELS, EditSink, type DocxReadingLabels } from "./edit/sink"
import { EditSurface, type DocxEditorMark } from "./edit/surface"
import { DOCX_MARK_LABELS, type DocxMarkLabels } from "./paint/marks"
import { unitDragSelection } from "./edit/unitDrag"
import { scrollSideways } from "./scrollSideways"
import { SidewaysHold } from "./sidewaysHold"
import { pageColorStyle, type DocxDocument } from "./store"
import {
	anchoredScrollTop,
	pageAt,
	pageMostInView,
	pageHeightAt,
	pageLeft,
	pageWidthAt,
	readViewport,
	stackPages,
	type PageLayout,
	type PagesViewport
} from "./viewport"

// Paged editing on the rendered pages, unstyled: the pages (only those in view mounted, patched line by line
// as edits lay them out again), the caret, selection and composition drawn over them, pointer and touch
// selection mapped through the layout's geometry, and the hidden input view that holds focus. State shows as
// data-* attributes, the look as --fo-* variables; toolbars come from useDocxEditor.

export interface DocxEditorHandle {
	// Focuses the text. An edit's frame scrolls to the caret while the text has focus, also when it takes focus after the
	// edit; `keepScroll` drops a scroll waiting for that frame.
	focus(options?: { readonly keepScroll?: boolean }): void
	scrollToCaret(): void
	scrollToPage(index: number, y?: number): void
	// Word's Go To a page: the caret to the start of the page's first body line, the page to the top of the view.
	goToPage(index: number): void
	// The selection's two ends on screen (client px; bottom of each end's line), for touch handles and a menu
	// placed next to the selection; undefined where an end is not drawn.
	selectionPoints(): { readonly start: ClientPoint | undefined; readonly end: ClientPoint | undefined }
	// Moves one end of the selection to a point on screen (a touch handle being dragged): the other end stays
	// where it was when the drag began, whichever side of it this one goes.
	dragSelectionEnd(end: "start" | "end", clientX: number, clientY: number): void
	// The handle was let go.
	endSelectionDrag(): void
	// The position under a point on screen in the story being edited (where a context menu was asked for). In Mobile
	// view editing moves to the note or text box shown there; with `enter: false` it stays where it is and the
	// position is the body's.
	hitTest(clientX: number, clientY: number, options?: { readonly enter: boolean }): HitResult | undefined
	// The selection as a copy writes it, for an app's own Cut and Copy (see EditSink.clipboardContent).
	clipboardContent(): { readonly html: string; readonly text: string } | undefined
	deleteSelection(): boolean
	// Pastes what the app read from the system clipboard (see EditSink.paste).
	paste(content: PastedContent): boolean
	selectAll(): boolean
	// The element that scrolls the pages (overlays an app places over them follow its scroll events).
	scrollElement(): HTMLElement | null
	// Where page `index` is on screen (client px), also while it is scrolled out of view and not drawn.
	pageClientRect(
		index: number
	): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | undefined
}

export interface ClientPoint {
	readonly x: number
	readonly y: number
	readonly height: number
}

// A press on an object the features find on the pages (DocxEditorProps.interactions).
export interface DocxObjectPress {
	readonly hit: ObjectHit
	readonly page: number
	// The press in page coordinates and on screen.
	readonly x: number
	readonly y: number
	readonly clientX: number
	readonly clientY: number
	readonly pointerType: string
	readonly pointerId: number
	// 1 for a click, 2 for a double click...
	readonly clicks: number
	readonly shiftKey: boolean
}

// Per kind of object, what a press on one does; true when it handled it (no caret is placed then).
export type DocxEditorInteractions = { readonly [K in ObjectHitKind]?: (press: DocxObjectPress) => boolean }

// What an app draws over one page (selection frames, handles, balloons' anchors), in page coordinates: the
// layer is scaled with the page.
export interface DocxPageOverlay {
	readonly index: number
	readonly width: number
	readonly height: number
	readonly zoom: number
}

export interface DocxEditorProps {
	// Fixed for the component's life: another editor needs another `key`.
	readonly editor: PagedEditor
	// The renderer's side of the same document (pages, tables, objects, media).
	readonly document: DocxDocument
	// 1 = 100 % (96 px per inch).
	readonly zoom: number
	readonly gap?: number
	// Room kept right of the pages (px on screen, a balloon column): the pages centre in what is left.
	readonly aside?: number
	readonly overscan?: number
	readonly className?: string
	// The accessible name of the editing area.
	readonly label: string
	// The id of an element describing it (how to leave it from the keyboard).
	readonly describedBy?: string
	readonly readOnly?: boolean
	// Cmd as the shortcut modifier (Apple platforms).
	readonly apple?: boolean
	// In the desktop app: the shortcuts the browser owns are the editor's (Word's line spacing). Read for the default
	// keys only.
	readonly desktop?: boolean
	// The Word keys in effect, by DOCX_KEYS id (a host's keymap), read at each key press; Word's on this platform
	// without them.
	readonly keyBindings?: DocxKeyBindings
	// Find requested (Mod+F), or Find and Replace (Ctrl+H): the app's own find.
	readonly onFind?: (replace: boolean) => void
	// Go To requested (Ctrl+G); without it the key finds.
	readonly onGoTo?: () => void
	// The page at the top of the view (index) and the page count, whenever either changes.
	readonly onPage?: (page: number, count: number) => void
	// Ranges to mark (spelling, search results), drawn as data-fo-mark boxes; sorted by `from` costs least.
	readonly marks?: readonly DocxEditorMark[]
	// Top-level blocks the input view renders on each side of the selection.
	readonly window?: number
	// Presses on objects on the pages, by kind (features find them: PagedEditor.hitObject).
	readonly interactions?: DocxEditorInteractions
	// Drawn over each page in view, above the caret and selection.
	readonly overlays?: (page: DocxPageOverlay) => ReactNode
	// The words formatting marks label breaks with (PagedEditor.formattingMarks shows them), English by default.
	readonly markLabels?: DocxMarkLabels
	// The words a screen reader announces note and comment references with, English by default.
	readonly readingLabels?: DocxReadingLabels
	readonly ref?: Ref<DocxEditorHandle>
}

const EMPTY_MARKS: readonly DocxEditorMark[] = []
const REGION_NAMES: Readonly<Record<number, string>> = {
	[Region.BODY]: "body",
	[Region.HEADER]: "header",
	[Region.FOOTER]: "footer",
	[Region.FOOTNOTE]: "footnote",
	[Region.ENDNOTE]: "endnote"
}
// A press held this long without moving selects the word (touch).
const LONG_PRESS_MS = 500
const TAP_SLOP = 10
// Presses this close in time (ms) and place (px) count as one double or triple click (pointerdown has no
// click count).
const CLICK_MS = 500
const CLICK_SLOP = 4
// Distance from the scroll area's edge where dragging scrolls; the speed (px per ms) per px past its start,
// and the most.
const AUTO_SCROLL_EDGE = 32
const AUTO_SCROLL_RATE = 0.02
const AUTO_SCROLL_MAX = 8

interface Layout extends PageLayout {
	readonly zoom: number
	readonly gap: number
	readonly aside: number
}

// The pages' places, the same object while they do not change (pages laid out again keep their size as a
// rule): what is drawn from it is not drawn again on a keystroke.
class PageLayouts {
	private last: Layout | undefined = undefined

	layout(document: DocxDocument, count: number, zoom: number, gap: number, aside: number): Layout {
		const last = this.last

		if (last !== undefined && last.tops.length === count && last.zoom === zoom && last.gap === gap && last.aside === aside) {
			let same = true

			for (let i = 0; i < count && same; i++)
				same = pageWidthAt(document, i, zoom) === last.widths[i] && pageHeightAt(document, i, zoom) === last.heights[i]

			if (same) return last
		}

		this.last = { ...stackPages(document, count, zoom, gap, aside), zoom, gap, aside }

		return this.last
	}
}

interface Drag {
	readonly pointer: number
	readonly anchor: number
	// What the press selected: a character position (a click), a word (double click), a paragraph (triple).
	readonly unit: "char" | "word" | "paragraph"
	// The word or paragraph pressed, kept selected whichever way the drag goes.
	readonly from: number
	readonly to: number
	// Where the press was (client px); a word or paragraph drag starts once the pointer has left it.
	readonly pressX: number
	readonly pressY: number
	moved: boolean
	// The selection last made by a word or paragraph drag (a move within one unit changes nothing).
	lastAnchor: number
	lastHead: number
	clientX: number
	clientY: number
	frame: number
	// The last auto-scroll frame's time (0: none yet).
	time: number
}

interface Click {
	time: number
	x: number
	y: number
	count: number
}

interface Touch {
	readonly pointer: number
	readonly x: number
	readonly y: number
	timer: ReturnType<typeof setTimeout> | undefined
	handled: boolean
}

export function DocxEditor(props: DocxEditorProps) {
	const { editor, document, zoom, ref } = props
	const gap = props.gap ?? 16
	const overscan = props.overscan ?? 1
	const aside = Math.max(0, props.aside ?? 0)
	const containerRef = useRef<HTMLDivElement | null>(null)
	const contentRef = useRef<HTMLDivElement | null>(null)
	const sinkHostRef = useRef<HTMLDivElement | null>(null)
	const sinkRef = useRef<EditSink | null>(null)
	const dragRef = useRef<Drag | null>(null)
	const touchRef = useRef<Touch | null>(null)
	const clickRef = useRef<Click>({ time: -Infinity, x: 0, y: 0, count: 0 })
	// The end a touch handle drag keeps fixed.
	const handleDragRef = useRef<{ end: "start" | "end"; fixed: number } | null>(null)
	const revealRef = useRef(true)
	// The scroll position as last scrolled to (a commit that shrinks the content clamps the element's own
	// before its effects run), and the layout it was in.
	const scrollTopRef = useRef(0)
	const anchorLayoutRef = useRef<Layout | null>(null)
	// What the frame requested does (requestFrame).
	const frameRef = useRef<{ id: number; draw: boolean; scroll: boolean; align: boolean; reveal: boolean }>({
		id: 0,
		draw: false,
		scroll: false,
		align: false,
		reveal: false
	})
	const [surface] = useState(() => new EditSurface(editor))
	const [layouts] = useState(() => new PageLayouts())
	const [sideways] = useState(() => new SidewaysHold())
	const [viewport, setViewport] = useState<PagesViewport>({ top: 0, height: 0, width: 0 })
	const [count, setCount] = useState(() => Math.max(editor.pageCount, document.pages.length))
	const [focused, setFocused] = useState(false)
	const [composing, setComposing] = useState(false)
	const [region, setRegion] = useState(() => editor.activeRegion)
	const readOnly = props.readOnly === true || editor.session.readOnly
	const layout = layouts.layout(document, count, zoom, gap, aside)
	const visible =
		count === 0
			? { first: 0, last: -1 }
			: {
					first: Math.max(0, pageAt(layout, viewport.top) - overscan),
					last: Math.min(count - 1, pageAt(layout, viewport.top + viewport.height) + overscan)
				}
	// The page in view: the one taking most of the view, as the viewer counts it (DocxPages).
	const pageInView = count === 0 ? 0 : pageMostInView(layout, viewport.top, viewport.height)
	const leftOf = (index: number): number => pageLeft(layout, index, viewport.width, aside, gap)

	// The painted caret on screen and its column's width, for the input view to put its own caret there.
	const caretClientRect = (): { left: number; top: number; height: number; width: number } | undefined => {
		const caret = surface.caret()
		const element = containerRef.current?.querySelector<HTMLElement>(`[data-fo-page="${String(caret?.index ?? -1)}"]`)
		const page = caret === undefined ? undefined : editor.page(caret.index)

		if (caret === undefined || page === undefined || element === null || element === undefined) return undefined

		const rect = element.getBoundingClientRect()
		const column = editor.geometry.columnBox(page, caret.box.line)

		return {
			left: rect.left + caret.box.x * zoom,
			top: rect.top + caret.box.top * zoom,
			height: caret.box.height * zoom,
			width: (column.right - column.left) * zoom
		}
	}

	// Where the pages are wider than the view: [start, end] on one line into it sideways (a caret of sideways text lies
	// across the page).
	const scrollSidewaysTo = (container: HTMLElement, start: CaretBox, end: CaretBox): void => {
		// A drawing's caret is at its anchor in the text, which may be far from where it is drawn.
		if (selectedDrawingPositions(editor.state).length > 0) return

		const left = leftOf(start.page)
		const from = left + start.x * zoom
		const to = left + (end.x + (end.width ?? 0)) * zoom
		const next = scrollSideways(container, layout.contentWidth, left - gap, from, to)

		if (next !== container.scrollLeft) container.scrollLeft = next
	}

	// `asked` by the host (a match found, a link followed): all of a selection on one line, else the caret alone.
	const scrollToCaret = (asked: boolean): void => {
		const container = containerRef.current
		const caret = editor.caret()

		if (container === null || caret === undefined) return

		const top = (layout.tops[caret.page] ?? 0) + caret.top * zoom
		const bottom = top + caret.height * zoom
		const margin = Math.min(40, container.clientHeight / 4)

		if (top < container.scrollTop + margin) container.scrollTop = Math.max(0, top - margin)
		else if (bottom > container.scrollTop + container.clientHeight - margin)
			container.scrollTop = bottom - container.clientHeight + margin

		if (!asked) {
			if (!sideways.held) scrollSidewaysTo(container, caret, caret)

			return
		}

		const { start, end } = editor.ends()

		if (start !== undefined && end !== undefined && start.page === end.page && start.line === end.line)
			scrollSidewaysTo(container, start, end)
		else scrollSidewaysTo(container, caret, caret)
	}

	// The page nearest to a point on screen (by y: between pages, the closer one) and the point in its
	// coordinates, inside the page.
	const pointAt = (clientX: number, clientY: number): { index: number; x: number; y: number } | undefined => {
		const content = contentRef.current

		if (content === null || count === 0) return undefined

		const rect = content.getBoundingClientRect()
		const y = clientY - rect.top
		let index = Math.min(count - 1, pageAt(layout, y))

		if (index > 0 && y < (layout.tops[index] ?? 0)) {
			const above = (layout.tops[index - 1] ?? 0) + (layout.heights[index - 1] ?? 0)

			if (y - above < (layout.tops[index] ?? 0) - y) index--
		}

		const width = (layout.widths[index] ?? 0) / zoom
		const height = (layout.heights[index] ?? 0) / zoom

		return {
			index,
			x: Math.max(0, Math.min(width, (clientX - rect.left - leftOf(index)) / zoom)),
			y: Math.max(0, Math.min(height, (y - (layout.tops[index] ?? 0)) / zoom))
		}
	}

	// The position under a point on screen, in the story being edited.
	const hitAt = (clientX: number, clientY: number): HitResult | undefined => {
		const point = pointAt(clientX, clientY)

		return point === undefined ? undefined : editor.hitTest(point.index, point.x, point.y)
	}

	// A press an app's interaction for the object under it took; false when there is none or it declined.
	const pressObject = (event: PointerEvent<HTMLDivElement>, clicks: number): boolean => {
		const interactions = props.interactions

		if (interactions === undefined) return false

		const point = pointAt(event.clientX, event.clientY)
		// Only the kinds the app acts on are looked for: one it leaves alone never hides one it takes under it.
		const hit =
			point === undefined
				? undefined
				: editor.hitObject(point.index, point.x, point.y, zoom, kind => interactions[kind] !== undefined)
		const handler = hit === undefined ? undefined : interactions[hit.kind]

		if (point === undefined || hit === undefined || handler === undefined) return false

		return handler({
			hit,
			page: point.index,
			x: point.x,
			y: point.y,
			clientX: event.clientX,
			clientY: event.clientY,
			pointerType: event.pointerType,
			pointerId: event.pointerId,
			clicks,
			shiftKey: event.shiftKey
		})
	}

	// Double-clicking a header, footer or note edits it; double-clicking the body goes back to it (as Word does).
	const switchStory = (clientX: number, clientY: number): void => {
		const point = pointAt(clientX, clientY)

		if (point === undefined) return

		const story = editor.storyAt(point.index, point.x, point.y)

		if (story >= 0 && story !== editor.activeStory) editor.enterStory(story, point.index)
		else if (story < 0 && editor.activeStory !== editor.body.session.story.story.index) editor.exitStory()
		else if (story >= 0) editor.geometry.preferPage(point.index)
	}

	const pageMove = (dir: 1 | -1, extend: boolean): boolean => {
		const container = containerRef.current
		const caret = editor.caret()

		if (container === null || caret === undefined) return false

		const step = container.clientHeight * 0.9
		const y = (layout.tops[caret.page] ?? 0) + (caret.top + caret.height / 2) * zoom + dir * step
		const index = Math.max(0, Math.min(count - 1, pageAt(layout, y)))
		const goal = editor.goalX() ?? caret.x
		const hit = editor.geometry.hitTest(index, goal, (y - (layout.tops[index] ?? 0)) / zoom, true)

		container.scrollTop = Math.max(0, container.scrollTop + dir * step)

		return hit === undefined ? false : editor.moveTo(hit, extend, true)
	}

	useImperativeHandle(ref, () => ({
		focus(options) {
			sinkRef.current?.focus()

			if (options?.keepScroll === true) frameRef.current.scroll = false
		},
		scrollToCaret: () => scrollToCaret(true),
		scrollToPage(index, y = 0) {
			const container = containerRef.current

			if (container !== null && index >= 0 && index < count)
				container.scrollTop = Math.max(0, (layout.tops[index] ?? 0) + y * zoom - gap)
		},
		goToPage(index) {
			const container = containerRef.current

			if (container === null || index < 0 || index >= count) return
			if (editor.activeStory !== editor.body.session.story.story.index) editor.exitStory()

			const hit = editor.geometry.hitTest(index, 0, 0, true)

			if (hit !== undefined) editor.moveTo(hit, false, false)

			revealRef.current = false
			container.scrollTop = Math.max(0, (layout.tops[index] ?? 0) - gap)
		},
		selectionPoints() {
			const content = contentRef.current?.getBoundingClientRect()
			const ends = editor.ends()
			const point = (box: typeof ends.start): ClientPoint | undefined =>
				box === undefined || content === undefined
					? undefined
					: {
							x: content.left + leftOf(box.page) + box.x * zoom,
							y: content.top + (layout.tops[box.page] ?? 0) + (box.top + box.height) * zoom,
							height: box.height * zoom
						}

			return { start: point(ends.start), end: point(ends.end) }
		},
		dragSelectionEnd(end, clientX, clientY) {
			const hit = hitAt(clientX, clientY)
			let drag = handleDragRef.current

			if (drag === null || drag.end !== end) {
				const selection = editor.selection()

				drag = { end, fixed: end === "start" ? selection.to : selection.from }
				handleDragRef.current = drag
				sideways.hold(drag)
			}

			if (hit !== undefined) editor.selectRange(drag.fixed, hit)
		},
		endSelectionDrag() {
			if (handleDragRef.current !== null) sideways.letGo(handleDragRef.current)

			handleDragRef.current = null
		},
		hitTest: hitAt,
		clipboardContent: () => sinkRef.current?.clipboardContent(),
		deleteSelection: () => sinkRef.current?.deleteSelection() ?? false,
		paste: content => sinkRef.current?.paste(content) ?? false,
		selectAll: () => sinkRef.current?.selectAll() ?? false,
		scrollElement: () => containerRef.current,
		pageClientRect(index) {
			const content = contentRef.current?.getBoundingClientRect()

			if (content === undefined || index < 0 || index >= count) return undefined

			return {
				left: content.left + leftOf(index),
				top: content.top + (layout.tops[index] ?? 0),
				width: layout.widths[index] ?? 0,
				height: layout.heights[index] ?? 0
			}
		}
	}))

	// Handlers the input view calls back read the current render's layout.
	const readOnlyRef = useRef(props.readOnly === true)
	const caretClientRectRef = useRef(caretClientRect)
	const pageMoveRef = useRef(pageMove)
	const onFindRef = useRef(props.onFind)
	const onGoToRef = useRef(props.onGoTo)
	const keyBindingsRef = useRef(props.keyBindings)
	const onPageRef = useRef(props.onPage)
	const scrollToCaretRef = useRef(scrollToCaret)

	// Zooming keeps the same spot of the same page at the top of the view, before the view is read below.
	useLayoutEffect(() => {
		const container = containerRef.current
		const previous = anchorLayoutRef.current

		anchorLayoutRef.current = layout

		if (container === null || previous === null || previous.zoom === layout.zoom || previous.tops.length === 0) return

		const top = anchoredScrollTop(previous, layout, scrollTopRef.current)

		container.scrollTop = top
		scrollTopRef.current = container.scrollTop
	}, [layout])

	// The view's size and scroll position: read in the commit that sizes the content (a scrollbar it brings or
	// takes away moves the pages in the same paint), then once per frame on scrolling and resizing.
	useLayoutEffect(() => {
		const container = containerRef.current

		if (container !== null) setViewport(readViewport(container))
	}, [layout.total, layout.contentWidth, layout.zoom])

	useEffect(() => {
		const container = containerRef.current

		if (container === null) return

		let frame = 0
		const read = (): void => {
			frame = 0
			setViewport(readViewport(container))
		}
		const schedule = (): void => {
			if (frame === 0) frame = requestAnimationFrame(read)
		}
		const onScroll = (): void => {
			scrollTopRef.current = container.scrollTop
			schedule()
		}
		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined

		// The user scrolling first: the caret is no longer brought into view (see revealCaret).
		const scrolled = (): void => {
			revealRef.current = false
		}

		scrollTopRef.current = container.scrollTop
		container.addEventListener("scroll", onScroll, { passive: true })
		container.addEventListener("wheel", scrolled, { passive: true })
		container.addEventListener("touchstart", scrolled, { passive: true })
		container.addEventListener("keydown", scrolled)
		observer?.observe(container)

		return () => {
			container.removeEventListener("scroll", onScroll)
			container.removeEventListener("wheel", scrolled)
			container.removeEventListener("touchstart", scrolled)
			container.removeEventListener("keydown", scrolled)
			observer?.disconnect()

			if (frame !== 0) cancelAnimationFrame(frame)
		}
	}, [])

	// The input view, for the editor's lifetime.
	useEffect(() => {
		const host = sinkHostRef.current

		if (host === null) return

		const sink = new EditSink(editor, host, {
			label: props.label,
			...(props.describedBy === undefined ? {} : { describedBy: props.describedBy }),
			...(props.readingLabels === undefined ? {} : { readingLabels: props.readingLabels }),
			readOnly: readOnlyRef.current,
			apple: props.apple === true,
			desktop: props.desktop === true,
			keyBindings: () => keyBindingsRef.current,
			...(props.window === undefined ? {} : { window: props.window }),
			caretClientRect: () => caretClientRectRef.current(),
			pageMove: (dir, extend) => pageMoveRef.current(dir, extend),
			onFind: replace => onFindRef.current?.(replace),
			onGoTo: () => {
				if (onGoToRef.current === undefined) onFindRef.current?.(false)
				else onGoToRef.current()
			}
		})
		const onFocus = (): void => setFocused(true)
		const onBlur = (): void => setFocused(false)
		const onComposition = (): void => setComposing(sink.composing)

		sinkRef.current = sink
		sink.view.dom.addEventListener("focus", onFocus)
		sink.view.dom.addEventListener("blur", onBlur)
		sink.view.dom.addEventListener("compositionstart", onComposition)
		sink.view.dom.addEventListener("compositionend", onComposition)
		// A sink built in place of one that had focus takes it as it is built, before these listened.
		setFocused(sink.focused && sink.view.dom.ownerDocument.hasFocus())

		return () => {
			sink.view.dom.removeEventListener("focus", onFocus)
			sink.view.dom.removeEventListener("blur", onBlur)
			sink.view.dom.removeEventListener("compositionstart", onComposition)
			sink.view.dom.removeEventListener("compositionend", onComposition)
			sink.destroy()
			sinkRef.current = null
		}
		// The input view lives as long as the editor; what it calls back reads the current render through refs.
	}, [editor])

	// Unmounted with focus: handed on before the view leaves the document (passive cleanups run after).
	useLayoutEffect(
		() => () => {
			sinkRef.current?.releaseFocus()
		},
		[]
	)

	useLayoutEffect(() => {
		readOnlyRef.current = props.readOnly === true
		sinkRef.current?.setReadOnly(props.readOnly === true)
		sinkRef.current?.setLabels(props.label, props.describedBy)
		sinkRef.current?.setReadingLabels(props.readingLabels ?? DOCX_READING_LABELS)
		caretClientRectRef.current = caretClientRect
		pageMoveRef.current = pageMove
		onFindRef.current = props.onFind
		onGoToRef.current = props.onGoTo
		keyBindingsRef.current = props.keyBindings
		onPageRef.current = props.onPage
		scrollToCaretRef.current = scrollToCaret
	})

	// Reported only when the page in view or the count changes, not on every scroll.
	useEffect(() => {
		onPageRef.current?.(pageInView, count)
	}, [pageInView, count])

	// Shown in place of another view of the document (Mobile view), the pages bring the caret's paragraph into
	// view once the layout has placed it, unless the user pressed or scrolled them first (revealRef).
	const revealCaret = (): void => {
		const container = containerRef.current
		const caret = revealRef.current ? editor.caret() : undefined

		if (container === null || caret === undefined) return

		revealRef.current = false

		const top = (layout.tops[caret.page] ?? 0) + caret.top * zoom

		if (top < container.scrollTop || top + caret.height * zoom > container.scrollTop + container.clientHeight)
			container.scrollTop = Math.max(0, top - container.clientHeight / 3)

		scrollSidewaysTo(container, caret, caret)
	}
	const revealCaretRef = useRef(revealCaret)

	// Overlays, scrolling to the caret and the input view's alignment happen once per frame, before it is
	// painted (after the pages were patched), whatever triggered them.
	const requestFrame = (work: { draw?: boolean; scroll?: boolean; align?: boolean; reveal?: boolean }): void => {
		const frame = frameRef.current

		// Plain assignments: the React Compiler does not lower `||=` (it would skip this component).
		if (work.draw === true) frame.draw = true
		if (work.scroll === true) frame.scroll = true
		if (work.align === true) frame.align = true
		if (work.reveal === true) frame.reveal = true

		if (frame.id !== 0) return

		frame.id = requestAnimationFrame(() => {
			const current = frameRef.current

			current.id = 0

			if (current.reveal) revealCaretRef.current()
			if (current.draw) surface.draw()
			if (current.scroll && sinkRef.current?.focused === true) scrollToCaretRef.current(false)
			if (current.align || current.draw) sinkRef.current?.align()

			current.draw = false
			current.scroll = false
			current.align = false
			current.reveal = false
		})
	}
	const requestFrameRef = useRef(requestFrame)
	const markLabels = props.markLabels ?? DOCX_MARK_LABELS
	const markLabelsRef = useRef(markLabels)

	useLayoutEffect(() => {
		requestFrameRef.current = requestFrame
		markLabelsRef.current = markLabels
		revealCaretRef.current = revealCaret
	})

	// Layout and selection changes from the editor.
	useEffect(
		() =>
			editor.subscribe(event => {
				if (event.type === "pages") {
					setCount(previous => (previous === event.count ? previous : event.count))

					if (!revealRef.current) return

					requestFrameRef.current({ reveal: true })

					// Laid out to the end without placing the caret: nothing left to wait for.
					if (event.final && editor.caret() === undefined) revealRef.current = false
				} else {
					if (event.type === "story") setRegion(editor.activeRegion)
					// Formatting marks shown or hidden (Show/Hide ¶).
					if (event.type === "document") surface.setFormattingMarks(editor.formattingMarks ? markLabelsRef.current : undefined)

					// What the view shows changed, not the caret (an edit reports a selection too): the pages stay where they are.
					requestFrameRef.current({ draw: true, scroll: event.type !== "document" })
				}
			}),
		[editor]
	)

	// The caret placed already (the pages laid out when shown): revealed in the first frame.
	useEffect(() => {
		requestFrameRef.current({ reveal: true })
	}, [])

	useEffect(
		() => () => {
			const frame = frameRef.current

			// Reset with the cancel: an id left behind would hold off every later frame (StrictMode's rehearsed
			// unmount keeps the component).
			if (frame.id !== 0) cancelAnimationFrame(frame.id)

			frame.id = 0
			surface.dispose()
		},
		[surface]
	)

	// Scrolling moves the painted caret on screen: the input view follows (IME windows anchor to it).
	useEffect(() => {
		if (focused) requestFrame({ align: true })
	}, [viewport.top, viewport.width, focused, zoom])

	// Pages painted from the renderer's current data, the view's pages reported; overlays redrawn when
	// anything they are drawn over changed.
	useLayoutEffect(() => {
		const session = document.session
		const media = document.media

		editor.setVisible(visible.first, visible.last)

		const repainted =
			session !== undefined && media !== undefined && surface.update(document.pages, { session, media, tables: document.tables })
		const marks = props.marks ?? EMPTY_MARKS
		const marked = surface.setMarks(marks)

		surface.setFormattingMarks(editor.formattingMarks ? markLabels : undefined)
		const changed = surface.setFocused(focused) || marked

		if (repainted || changed) requestFrame({ draw: true })
	})

	const stopAutoScroll = (): void => {
		const drag = dragRef.current

		if (drag !== null && drag.frame !== 0) cancelAnimationFrame(drag.frame)
	}

	// The selection to the pointer: by character from the press, or by whole words or paragraphs from the one
	// pressed (Word's double- and triple-click drags), which a jitter within the click slop leaves as it is.
	const extendDrag = (drag: Drag): void => {
		if (drag.unit !== "char" && !drag.moved) {
			if (Math.hypot(drag.clientX - drag.pressX, drag.clientY - drag.pressY) <= CLICK_SLOP) return

			drag.moved = true
		}

		const hit = hitAt(drag.clientX, drag.clientY)

		if (hit === undefined) return

		if (drag.unit === "char") {
			editor.selectRange(drag.anchor, hit)

			return
		}

		const under = drag.unit === "word" ? editor.geometry.wordRange(hit.pos) : editor.geometry.paragraphRange(hit.pos)
		const { anchor, head } = unitDragSelection(drag, under)

		if (anchor === drag.lastAnchor && head === drag.lastHead) return

		drag.lastAnchor = anchor
		drag.lastHead = head
		// A unit's end belongs to the line it ends, its start to the line it starts.
		editor.selectRange(anchor, { ...hit, pos: head, affinity: head < anchor ? 1 : -1, atom: false })
	}

	// Dragging near or past the scroll area's edge scrolls, faster the farther past it.
	const autoScroll = (time: number): void => {
		const drag = dragRef.current
		const container = containerRef.current

		if (drag === null || container === null) return

		const rect = container.getBoundingClientRect()
		const past =
			drag.clientY < rect.top + AUTO_SCROLL_EDGE
				? drag.clientY - rect.top - AUTO_SCROLL_EDGE
				: drag.clientY > rect.bottom - AUTO_SCROLL_EDGE
					? drag.clientY - rect.bottom + AUTO_SCROLL_EDGE
					: 0
		const elapsed = drag.time === 0 ? 16 : Math.min(50, Math.max(0, time - drag.time))

		drag.frame = 0

		if (past === 0) {
			drag.time = 0

			return
		}

		drag.time = time

		const speed = Math.min(AUTO_SCROLL_MAX, Math.abs(past) * AUTO_SCROLL_RATE)

		container.scrollTop += Math.sign(past) * Math.max(1, Math.round(speed * elapsed))
		// The pages moved under the pointer: past any jitter.
		drag.moved = true
		extendDrag(drag)

		drag.frame = requestAnimationFrame(autoScroll)
	}

	// A press on the pages or the room around them (not the scroll bar).
	const onContent = (event: PointerEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>): boolean => {
		const container = containerRef.current

		if (event.button !== 0 || container === null || !(event.target instanceof Node) || !container.contains(event.target)) return false
		if (event.target !== container) return true

		const rect = container.getBoundingClientRect()

		return event.clientX - rect.left < container.clientWidth && event.clientY - rect.top < container.clientHeight
	}

	// The browser's own handling of a press (focus moving to the pages, a native selection) never runs: on
	// touch it is the compatibility mousedown after a tap (the pointer events left scrolling alone).
	const onMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
		if (onContent(event)) event.preventDefault()
	}

	// A single press (click or tap) while a story other than the body is edited: on another page's copy of the
	// header being edited it moves the caret there; in the body it leaves a note for it (a note is edited beside
	// the body, a header or footer only by double-clicking).
	const pressOutsideStory = (clientX: number, clientY: number): void => {
		if (editor.activeStory === editor.body.session.story.story.index) return

		const point = pointAt(clientX, clientY)
		const story = point === undefined ? -1 : editor.storyAt(point.index, point.x, point.y)
		const region = editor.activeRegion

		if (point !== undefined && story === editor.activeStory) editor.geometry.preferPage(point.index)
		else if (story < 0 && (region === Region.FOOTNOTE || region === Region.ENDNOTE)) editor.exitStory()
	}

	const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
		revealRef.current = false

		if (!onContent(event)) return

		sideways.press(event.pointerId)

		// Control+click on a Mac is the secondary click: the context menu's, which keeps the selection it is in.
		if (props.apple === true && event.pointerType === "mouse" && event.ctrlKey) return

		if (event.pointerType === "touch") {
			// Touch scrolls; a tap places the caret, a long press selects the word.
			const touch: Touch = { pointer: event.pointerId, x: event.clientX, y: event.clientY, timer: undefined, handled: false }

			touch.timer = setTimeout(() => {
				touch.timer = undefined

				if (touchRef.current !== touch) return

				pressOutsideStory(touch.x, touch.y)

				const hit = hitAt(touch.x, touch.y)

				if (hit === undefined) return

				touch.handled = true
				editor.selectWord(hit.pos)
				sinkRef.current?.focus()
			}, LONG_PRESS_MS)
			touchRef.current = touch

			return
		}

		event.preventDefault()

		// Presses at one point of the document (scrolling in between moves it), Shift+click extending.
		const click = clickRef.current
		const content = contentRef.current?.getBoundingClientRect()
		const x = event.clientX - (content?.left ?? 0)
		const y = event.clientY - (content?.top ?? 0)
		const again = !event.shiftKey && event.timeStamp - click.time <= CLICK_MS && Math.hypot(x - click.x, y - click.y) <= CLICK_SLOP

		click.count = event.shiftKey ? 1 : event.detail > 0 ? event.detail : again ? click.count + 1 : 1
		click.time = event.timeStamp
		click.x = x
		click.y = y

		const clicks = click.count
		const onPage = event.target instanceof Element && event.target.closest("[data-fo-page]") !== null

		if (onPage && pressObject(event, clicks)) {
			sinkRef.current?.focus()

			return
		}

		if (clicks === 2 && onPage) switchStory(event.clientX, event.clientY)
		else pressOutsideStory(event.clientX, event.clientY)

		const hit = hitAt(event.clientX, event.clientY)

		if (hit === undefined) return

		if (clicks >= 3) editor.selectParagraph(hit.pos)
		else if (clicks === 2) editor.selectWord(hit.pos)
		else editor.select(hit, event.shiftKey)

		sinkRef.current?.focus()

		const selection = editor.selection()

		dragRef.current = {
			pointer: event.pointerId,
			anchor: selection.anchor,
			unit: clicks >= 3 ? "paragraph" : clicks === 2 ? "word" : "char",
			from: selection.from,
			to: selection.to,
			pressX: event.clientX,
			pressY: event.clientY,
			moved: false,
			lastAnchor: selection.anchor,
			lastHead: selection.head,
			clientX: event.clientX,
			clientY: event.clientY,
			frame: 0,
			time: 0
		}
		event.currentTarget.setPointerCapture(event.pointerId)
	}

	const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
		const touch = touchRef.current

		if (touch !== null && touch.pointer === event.pointerId) {
			if (Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > TAP_SLOP && touch.timer !== undefined) {
				clearTimeout(touch.timer)
				touch.timer = undefined
				touch.handled = true
			}

			return
		}

		const drag = dragRef.current

		if (drag === null || drag.pointer !== event.pointerId) return

		drag.clientX = event.clientX
		drag.clientY = event.clientY
		extendDrag(drag)

		if (drag.frame === 0) drag.frame = requestAnimationFrame(autoScroll)
	}

	const endDrag = (pointer: number): void => {
		if (dragRef.current?.pointer === pointer) {
			stopAutoScroll()
			dragRef.current = null
		}
	}

	// A gesture the browser took over (scrolling, a system gesture): nothing is selected or focused.
	const onPointerCancel = (event: PointerEvent<HTMLDivElement>): void => {
		const touch = touchRef.current

		if (touch !== null && touch.pointer === event.pointerId) {
			if (touch.timer !== undefined) clearTimeout(touch.timer)

			touchRef.current = null
		}

		endDrag(event.pointerId)
	}

	const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
		const touch = touchRef.current

		if (touch !== null && touch.pointer === event.pointerId) {
			if (touch.timer !== undefined) clearTimeout(touch.timer)

			touchRef.current = null

			if (!touch.handled) {
				const object = pressObject(event, 1)

				if (!object) pressOutsideStory(event.clientX, event.clientY)

				const hit = object ? undefined : hitAt(event.clientX, event.clientY)

				if (hit !== undefined) editor.select(hit)

				// Focus in the gesture itself: mobile keyboards only open from one.
				sinkRef.current?.focus()
			}

			return
		}

		endDrag(event.pointerId)
	}

	const pages = []

	for (let index = visible.first; index <= visible.last; index++) {
		const width = layout.widths[index] ?? 0
		const height = layout.heights[index] ?? 0

		pages.push(
			<EditorPage
				key={index}
				index={index}
				surface={surface}
				zoom={zoom}
				top={layout.tops[index] ?? 0}
				left={leftOf(index)}
				width={width}
				height={height}
				pending={pendingPage(document.pages[index])}
				overlay={props.overlays?.({ index, width: width / zoom, height: height / zoom, zoom })}
			/>
		)
	}

	return (
		<div
			className={props.className === undefined ? "fo-docx-editor" : `fo-docx-editor ${props.className}`}
			data-fo-editing=""
			data-fo-status={document.status}
			data-fo-story={REGION_NAMES[region] ?? "other"}
			{...(focused ? { "data-fo-focused": "" } : {})}
			{...(composing ? { "data-fo-composing": "" } : {})}
			{...(readOnly ? { "data-fo-read-only": "" } : {})}
		>
			<div
				ref={containerRef}
				className="fo-docx-pages"
				// The input view is what assistive technology reads; the pages are its picture.
				aria-hidden="true"
				onMouseDown={onMouseDown}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={onPointerCancel}
			>
				<div
					ref={contentRef}
					className="fo-docx-pages-content"
					style={{ height: layout.total, width: layout.contentWidth, ...pageColorStyle(document.pageColor) }}
				>
					{pages}
				</div>
			</div>
			<div
				ref={sinkHostRef}
				className="fo-docx-sink-host"
			/>
		</div>
	)
}

interface EditorPageProps {
	readonly index: number
	readonly surface: EditSurface
	readonly zoom: number
	readonly top: number
	readonly left: number
	readonly width: number
	readonly height: number
	readonly pending: boolean
	readonly overlay: ReactNode
}

function EditorPage({ index, surface, zoom, top, left, width, height, pending, overlay }: EditorPageProps) {
	const hostRef = useRef<HTMLDivElement | null>(null)
	const layerRef = useRef<HTMLDivElement | null>(null)

	useLayoutEffect(() => {
		const host = hostRef.current
		const layer = layerRef.current

		if (host === null || layer === null) return

		surface.mount(index, host, layer)

		return () => surface.unmount(index)
	}, [index, surface])

	return (
		<div
			className="fo-docx-page"
			data-fo-page={index}
			{...(pending ? { "data-fo-pending": "" } : {})}
			style={{ top, left, width, height }}
		>
			<div
				className="fo-docx-page-scale"
				style={{ transform: zoom === 1 ? undefined : `scale(${zoom})` }}
			>
				<div ref={hostRef} />
				<div
					ref={layerRef}
					className="fo-docx-edit-layer"
				/>
				{overlay === undefined || overlay === null ? null : (
					// In page coordinates; what is drawn takes pointer events back where it needs them.
					<div
						className="fo-docx-page-overlay"
						style={{ position: "absolute", left: 0, top: 0, width: width / zoom, height: height / zoom, pointerEvents: "none" }}
					>
						{overlay}
					</div>
				)}
			</div>
		</div>
	)
}

// A page not laid out yet, or a stand-in for one the layout evicted: drawn once its data comes.
function pendingPage(page: DocxDocument["pages"][number] | undefined): boolean {
	return page === undefined || page.resident === false
}
