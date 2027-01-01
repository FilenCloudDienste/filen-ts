import {
	useEffect,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type PointerEvent as ReactPointerEvent
} from "react"
import { useTranslation } from "react-i18next"
import {
	CALLOUT_BORDER,
	type PdfAnnotationInfo,
	type PdfPoint,
	type PdfPresetStamp,
	type PdfRect
} from "@filen/office/core/pdfedit/annotations"
import type { PdfCommandResult } from "@filen/office/core/pdfedit"
import { isImeKeydown } from "@filen/shared/keymap"
import { isMupdfDocument, type PdfEditSessionModel } from "@filen/office/react/pdfedit"
import {
	calloutLeader,
	canMove,
	canResize,
	INK_IDLE,
	inkPointer,
	markupPointer,
	markupTool,
	PdfAnchorHandle,
	PdfPlacementIndicator,
	PdfSelectionFrame,
	PdfTextBoxEditor,
	PdfToolDraftOverlay,
	polyDraftPoints,
	polyKey,
	polyPointer,
	polyTool,
	quadsFromLines,
	RECT_TOOL_IDLE,
	rectStyle,
	rectToolDraft,
	rectToolKey,
	rectToolPointer,
	SELECT_IDLE,
	selectPointer,
	shapeKey,
	shapePointer,
	shapeTool,
	stampSize,
	TEXT_BOX_IDLE,
	TOOL_CLICK_SLOP,
	textBoxAnchor,
	textBoxDraft,
	textBoxDropped,
	textBoxEdit,
	textBoxFinish,
	textBoxInput,
	textBoxKey,
	textBoxPointer,
	type InkState,
	type MarkupState,
	type PdfTextLine,
	type PdfToolDraft,
	type PolyCommit,
	type PolyState,
	type RectSize,
	type RectToolState,
	type SelectCommit,
	type SelectState,
	type ShapeCommit,
	type ShapeState,
	type TextBoxCommit,
	type TextBoxMove,
	type TextBoxState,
	type ToolKey,
	type ToolPointer,
	type ToolStep
} from "@filen/office/react/pdfedit/tools"
import { PdfAnnotationPopover, type PdfAnnotationStyleChange } from "@/features/pdf/annotations/annotationPopover"
import { annotationStoreOf, type PdfAnnotationStore } from "@/features/pdf/annotations/annotationStore"
import { downloadAttachmentTold } from "@/features/pdf/annotations/attachments"
import {
	annotationLabel,
	ANNOTATION_TEXT_STYLE,
	deviceMeasureUnit,
	markupKindOf,
	measureKindOf,
	placementToolKey,
	polyShapeOf,
	PRESET_STAMP_SIZE,
	readingOrder,
	shapeKindOf,
	stampVariantOf,
	textBoxPaper,
	textBoxStyle,
	type AnnotationMode
} from "@/features/pdf/annotations/annotationTools.logic"
import {
	pageLayerStyle,
	pageSpace,
	textLines,
	viewBox,
	viewerAnnotationInfos,
	type PageSpace
} from "@/features/pdf/annotations/pageSpace.logic"
import { editShown } from "@/features/pdf/annotations/shownEdit"
import { changeText, fitTextBox, grownRect, loadTextBoxFace, textBoxLook } from "@/features/pdf/annotations/textBoxFit"
import { usePageRotate } from "@/features/pdf/annotations/usePageRotate"
import { textFontStack } from "@/features/pdf/fillSign/fillSign.logic"
import { pagesTakeFocus, pdfFocusFree } from "@/features/pdf/lib/toolKeys"
import { useAnnouncement } from "@/features/pdf/tools/liveRegion"
import type { PdfToolContext, PdfToolOverlayProps } from "@/features/pdf/tools/registry"
import "@filen/office/css/pdfedit.css"

// The annotation tools on one page: the overlay every annotation tool draws with (tools/*.tool.tsx pick its mode).
// Pointer and keyboard input go through the headless tool state machines (react/pdfedit/tools) in page space; a
// finished gesture is one editor command through the tool context, which starts the editor first when the viewer
// still shows pdf.js (the gesture is replayed into it). Selecting shows the popover; a new annotation is selected and,
// for one-shot tools, the tool goes back to selection. Before the swap the page's annotations come from pdf.js (same
// object numbers as the editor's); after it, from the editor (the store).

// How far (CSS pixels) a press may miss an annotation or a handle.
const HIT_SLOP_PX = 5
const POPOVER_GAP_PX = 8
// The text lines of a page whose text is not read (yet).
const NO_LINES: readonly PdfTextLine[] = []

type PointerType = ToolPointer["type"]

interface LayerProps extends PdfToolOverlayProps {
	readonly mode: AnnotationMode
}

// The viewer's annotations of the page (before the swap).
function useViewerAnnotations(document: PdfToolOverlayProps["document"], page: number): readonly unknown[] | null {
	const engine = isMupdfDocument(document)
	const [read, setRead] = useState<{ readonly document: unknown; readonly page: number; readonly annotations: unknown[] } | null>(null)

	useEffect(() => {
		if (engine) return

		let live = true

		void document
			.getPage(page + 1)
			.then(proxy => proxy.getAnnotations({ intent: "display" }))
			.then(
				annotations => {
					if (live) setRead({ document, page, annotations })
				},
				() => undefined
			)

		return () => {
			live = false
		}
	}, [document, page, engine])

	return read?.document === document && read.page === page ? read.annotations : null
}

// The page's text items, for a markup drag's draft.
function usePageText(document: PdfToolOverlayProps["document"], page: number, wanted: boolean): readonly unknown[] | null {
	const [read, setRead] = useState<{ readonly document: unknown; readonly page: number; readonly items: readonly unknown[] } | null>(null)

	useEffect(() => {
		if (!wanted) return

		let live = true

		void document
			.getPage(page + 1)
			.then(proxy => proxy.getTextContent())
			.then(
				content => {
					if (live) setRead({ document, page, items: content.items })
				},
				() => undefined
			)

		return () => {
			live = false
		}
	}, [document, page, wanted])

	return read?.document === document && read.page === page ? read.items : null
}

// The nearest ancestor that scrolls (the page column), for the hand.
function scrollParent(element: Element | null): HTMLElement | null {
	for (let current = element?.parentElement ?? null; current !== null; current = current.parentElement) {
		const overflow = getComputedStyle(current).overflowY

		if ((overflow === "auto" || overflow === "scroll") && current.scrollHeight > current.clientHeight) return current
	}

	return null
}

export function PdfAnnotationLayer(props: LayerProps) {
	const rotate = usePageRotate(props.document, props.page)

	if (rotate === null) return null

	return (
		<AnnotationLayer
			{...props}
			space={pageSpace(props.viewport, rotate)}
		/>
	)
}

// Runs a command that makes an annotation, with the author's name (asked for the first time), then selects what it
// made (unless `select` is false). `finish` ends the tool as soon as the command is on its way: the editor may still be
// starting, or a save hold it, and a tool picked meanwhile stays.
function made(
	context: PdfToolContext,
	store: PdfAnnotationStore,
	make: (session: PdfEditSessionModel, author: string) => Promise<PdfCommandResult>,
	finish?: () => void,
	select = true
): void {
	if (!context.editable) return

	void store.author().then(author => {
		if (author === null) return

		context.edit(async session => {
			const result = await make(session, author)

			if (select && result.created !== undefined) store.selectRef(result.created)

			return result
		})
		finish?.()
	})
}

function AnnotationLayer({ context, page, document, variant, mode, space }: LayerProps & { readonly space: PageSpace }) {
	const { t } = useTranslation("preview")
	const store = annotationStoreOf(context.swap)
	const shared = useSyncExternalStore(store.subscribe, store.getState)
	const engine = isMupdfDocument(document)
	const viewerAnnotations = useViewerAnnotations(document, page)
	const items = usePageText(document, page, mode === "markup")
	const rootRef = useRef<HTMLDivElement | null>(null)
	const hintId = useId()
	const dropped = useRef(false)
	// The pointer whose press is under way.
	const pressed = useRef<{ readonly id: number; readonly type: string } | null>(null)
	// Whether the tool ended since the last press began.
	const ended = useRef(false)
	// The markup tool's text lines and what they were built from (built once per text and page space, when a drag
	// first needs them).
	const linesBuilt = useRef<{
		readonly items: readonly unknown[]
		readonly space: PageSpace
		readonly lines: readonly PdfTextLine[]
	} | null>(null)
	// A hand drag: where it started, and the scroller it pans (found once, on the press).
	const hand = useRef<{
		readonly x: number
		readonly y: number
		readonly left: number
		readonly top: number
		readonly scroller: HTMLElement
	} | null>(null)
	const [select, setSelect] = useState<SelectState>(SELECT_IDLE)
	const [textBox, setTextBox] = useState<TextBoxState>(TEXT_BOX_IDLE)
	// The existing text box last opened for typing, as last read.
	const [openedBox, setOpenedBox] = useState<PdfAnnotationInfo | null>(null)
	const [ink, setInk] = useState<InkState>(INK_IDLE)
	const [markup, setMarkup] = useState<MarkupState>(() => markupTool(markupKindOf(variant)))
	const [shape, setShape] = useState<ShapeState>(() => shapeTool(shapeKindOf(variant)))
	// The distance measurement's line.
	const [measureLine, setMeasureLine] = useState<ShapeState>(() => shapeTool("Line"))
	const [rect, setRect] = useState<RectToolState>(RECT_TOOL_IDLE)

	// The annotations shown: the editor's (read through the store), else the viewer's.
	const annotations: readonly PdfAnnotationInfo[] = engine
		? (store.annotations(page) ?? [])
		: viewerAnnotationInfos(viewerAnnotations ?? [], page, space)
	const selected = shared.selected?.page === page ? shared.selected : null
	const handing = mode === "hand" || (shared.hand && mode !== "select")
	const kind = markupKindOf(variant)
	const shapeKind = shapeKindOf(variant)
	const polyShape = mode === "shape" ? polyShapeOf(variant) : null
	const measureKind = measureKindOf(variant)
	const callout = mode === "textBox" && variant === "callout"
	// The vertex tool in use (a polygon, cloud or polyline shape, a perimeter or an area), and whether it closes.
	const vertexClosed =
		polyShape !== null ? polyShape.closed : mode === "measure" && measureKind !== "distance" ? measureKind === "area" : null
	const vertexFor = `${mode}:${variant ?? ""}`
	const [poly, setPoly] = useState<{ readonly tool: string; readonly state: PolyState }>(() => ({
		tool: vertexFor,
		state: polyTool(vertexClosed === true)
	}))

	// A variant chosen anew starts its tool afresh.
	if (markup.kind !== kind) setMarkup(markupTool(kind))
	if (shape.kind !== shapeKind) setShape(shapeTool(shapeKind))
	if (poly.tool !== vertexFor) setPoly({ tool: vertexFor, state: polyTool(vertexClosed === true) })

	const stepPoly = (next: PolyState): void => {
		if (next !== poly.state) setPoly({ tool: poly.tool, state: next })
	}

	const tolerance = HIT_SLOP_PX / Math.max(0.01, space.scale)
	const stamp = stampVariantOf(variant)
	const stampRect: RectSize =
		stamp === "image" || stamp === "imageFilen"
			? shared.image === null
				? PRESET_STAMP_SIZE
				: stampSize(shared.image.width, shared.image.height)
			: PRESET_STAMP_SIZE

	const point = (event: { readonly clientX: number; readonly clientY: number }): PdfPoint => {
		const box = rootRef.current?.getBoundingClientRect()

		return box === undefined ? [0, 0] : space.toPage(event.clientX - box.left, event.clientY - box.top)
	}
	// The page's text lines for the markup tool (none while its text is read).
	const textLinesOf = (): readonly PdfTextLine[] => {
		if (items === null) return NO_LINES

		const built = linesBuilt.current

		if (built?.items === items && built.space === space) return built.lines

		const lines = textLines(items, space)

		linesBuilt.current = { items, space, lines }

		return lines
	}
	const toolPointer = (type: PointerType, event: ReactPointerEvent): ToolPointer => ({
		type,
		page,
		box: space.box,
		point: point(event),
		shift: event.shiftKey
	})

	// --- Commits ---

	const finishTool = (): void => {
		ended.current = true
		context.finish()
	}

	// A move, resize or delete of an existing annotation (the select tool's, or a text box picked up by its tool).
	// `before`: the selection the change was made from, when the selection shows its result already.
	const editAnnotation = (commit: Exclude<SelectCommit, { readonly kind: "select" }>, before: PdfAnnotationInfo | null): void => {
		if (!context.editable) return

		editShown(context, before, session => {
			switch (commit.kind) {
				case "move":
					return session.dispatch("annotations.move", { ...commit.ref, dx: commit.dx, dy: commit.dy })
				case "resize":
					// Only a text box's text is laid out again for its new size.
					return store.mayBeTextBox(commit.ref)
						? session.dispatchText("annotations.resize", { ...commit.ref, rect: commit.rect })
						: session.dispatch("annotations.resize", { ...commit.ref, rect: commit.rect })
				case "anchor":
					return session.dispatch("annotations.anchor", { ...commit.ref, anchor: commit.anchor })
				case "delete":
					return session.dispatch("annotations.delete", commit.ref)
			}
		})
	}

	// `leaving`: the overlay is going away, so the tool in effect and the selection are not this box's to change.
	const commitTextBox = (commit: TextBoxCommit, leaving = false): void => {
		if (commit.id !== undefined) {
			const ref = { page: commit.page, id: commit.id }

			context.edit(session =>
				commit.text.trim() === "" ? session.dispatch("annotations.delete", ref) : changeText(session, store, ref, commit.text)
			)

			return
		}

		const anchor = commit.anchor

		made(
			context,
			store,
			(session, author) =>
				anchor === undefined
					? session.dispatchText("annotations.textBox", {
							...ANNOTATION_TEXT_STYLE,
							page,
							author,
							rect: commit.rect,
							text: commit.text
						})
					: session.dispatchText("annotations.callout", {
							...ANNOTATION_TEXT_STYLE,
							page,
							author,
							rect: commit.rect,
							text: commit.text,
							anchor
						}),
			leaving ? undefined : finishTool,
			!leaving
		)
	}

	const openBox = (info: PdfAnnotationInfo): void => {
		setOpenedBox(info)
		// The viewer does not know all of the box's look and place: the editor, about to be needed anyway, tells them.
		context.swap.warm()
		void loadTextBoxFace(textBoxStyle(info).font)
	}

	// One text box step: an edit that ends is done with (its editor's blur must not end it again); a new box dropped
	// with nothing to commit ends the tool as a placed one does.
	const stepTextBox = (step: ToolStep<TextBoxState, TextBoxCommit | TextBoxMove>): void => {
		const before = textBox

		setTextBox(step.state)

		if (step.state.editing?.id !== undefined && before.move?.selected != null) openBox(before.move.selected)

		if ((before.editing === null) !== (step.state.editing === null)) dropped.current = before.editing !== null

		const commit = step.commit

		if (commit === undefined) {
			if (textBoxDropped(before, step)) finishTool()
		} else if ("kind" in commit) editAnnotation(commit, null)
		else commitTextBox(commit)
	}

	// Text still being typed when the overlay goes (another tool picked, the page scrolled far out of view) is
	// committed, as when its editor loses the focus: React reports no blur of an element it removes. Not an edit that
	// ended already, nor text typed on an editor whose changes were discarded.
	const leave = useEffectEvent((): void => {
		const { commit } = textBoxFinish(textBox)

		if (commit === undefined || dropped.current) return
		if (engine && context.swap.getSnapshot().kind === "view") return

		commitTextBox(commit, true)
	})

	// A passive effect: the viewer's own cleanup (usePdfEdit) runs before it when the whole viewer closes.
	useEffect(
		() => () => {
			leave()
		},
		[]
	)

	// A shape drawn with the pointer or placed from the keyboard: a line (an arrow with its head) or a rect shape.
	const commitShape = (commit: ShapeCommit): void => {
		made(
			context,
			store,
			(session, author) =>
				commit.kind === "Line"
					? session.dispatch("annotations.line", {
							page: commit.page,
							author,
							from: commit.from,
							to: commit.to,
							...(variant === "Arrow" ? { end: "OpenArrow" as const } : {})
						})
					: session.dispatch("annotations.shape", { page: commit.page, author, kind: commit.kind, rect: commit.rect }),
			finishTool
		)
	}

	// A path drawn vertex by vertex: a polygon, cloud or polyline shape, or a perimeter or area measurement.
	const commitPoly = (commit: PolyCommit): void => {
		if (mode === "measure") {
			commitMeasure(commit.page, commit.points)

			return
		}

		if (polyShape === null) return

		made(
			context,
			store,
			(session, author) =>
				session.dispatch("annotations.poly", {
					page: commit.page,
					author,
					kind: polyShape.kind,
					vertices: commit.points,
					...(polyShape.cloud ? { cloud: true } : {})
				}),
			finishTool
		)
	}

	const commitMeasure = (target: number, points: readonly PdfPoint[]): void => {
		made(
			context,
			store,
			(session, author) =>
				session.dispatch("annotations.measure", { page: target, author, kind: measureKind, points, unit: deviceMeasureUnit() }),
			finishTool
		)
	}

	const placeStamp = (placed: { readonly page: number; readonly rect: PdfRect }): void => {
		if (stamp === "image" || stamp === "imageFilen") {
			const image = shared.image

			if (image === null) {
				store.wantImage({
					page: placed.page,
					at: [(placed.rect[0] + placed.rect[2]) / 2, (placed.rect[1] + placed.rect[3]) / 2],
					box: space.box,
					source: stamp === "imageFilen" ? "filen" : "device"
				})

				return
			}

			store.setImage(null)
			made(
				context,
				store,
				(session, author) =>
					session.dispatch("annotations.image", { page: placed.page, author, rect: placed.rect, image: image.bytes }),
				finishTool
			)

			return
		}

		const name: PdfPresetStamp = stamp

		made(
			context,
			store,
			(session, author) => session.dispatch("annotations.stamp", { page: placed.page, author, rect: placed.rect, name }),
			finishTool
		)
	}

	const placeNote = (at: PdfPoint): void => {
		if (!context.editable) return

		store.compose({ kind: "note", page, at })
		// The note is posted through the editor: from the viewer, it starts (and reads the threads once it is there).
		context.swap.warm()
		finishTool()
	}

	// The file is asked for by the host (its file chooser opens in the commit of this click).
	const placeAttachment = (at: PdfPoint): void => {
		if (!context.editable) return

		store.wantAttachment({ page, at })
	}

	// --- Pointer ---

	// Whether the tool takes the event: one pointer at a time, from its primary press until it lifts, and a hover while
	// nothing is pressed. A press whose end was never seen gives way to the next primary one of its kind of pointer, and
	// any press to a pen's: the hand writing with it may already rest on the page.
	const takesPointer = (type: PointerType, event: ReactPointerEvent): boolean => {
		const current = pressed.current
		const own = current?.id === event.pointerId

		switch (type) {
			case "down":
				if (event.button !== 0) return false
				if (current !== null && !own && !(event.isPrimary && (event.pointerType === current.type || event.pointerType === "pen")))
					return false

				pressed.current = { id: event.pointerId, type: event.pointerType }
				ended.current = false

				return true
			case "move":
				return current === null || own
			default:
				if (own) pressed.current = null

				return own
		}
	}

	const onPointer = (type: PointerType, event: ReactPointerEvent<HTMLDivElement>): void => {
		if (!takesPointer(type, event)) return

		if (type === "down" && event.target instanceof Element) event.target.setPointerCapture(event.pointerId)

		if (handing) {
			const drag = hand.current

			if (type === "down") {
				const scroller = scrollParent(rootRef.current)

				hand.current =
					scroller === null
						? null
						: { x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop, scroller }
			} else if (type === "move") {
				if (drag !== null)
					drag.scroller.scrollTo({ left: drag.left - (event.clientX - drag.x), top: drag.top - (event.clientY - drag.y) })
			} else hand.current = null

			return
		}

		const input = toolPointer(type, event)

		switch (mode) {
			case "select": {
				// Where editing isn't allowed a press only selects, and a drag begun before is dropped.
				const step = selectPointer({ selected, drag: context.editable ? select.drag : null }, input, { annotations, tolerance })
				const drag = context.editable ? step.state.drag : null

				// A move with nothing dragged changes nothing: no render.
				if (drag !== select.drag) setSelect({ selected: null, drag })

				if (step.state.selected !== selected) store.select(step.state.selected)

				const commit = step.commit

				if (commit !== undefined && commit.kind !== "select") editAnnotation(commit, selected)

				return
			}
			case "textBox":
				stepTextBox(textBoxPointer(textBox, input, { annotations, tolerance }, callout))

				return
			case "draw": {
				const step = inkPointer(ink, input)
				const commit = step.commit

				setInk(step.state)

				if (commit === undefined || !context.editable) return

				void store.author().then(author => {
					if (author === null) return

					context.edit(async session => {
						const revision = session.getSnapshot().state.revision
						const target = store.inkTarget(commit.page, revision)
						const result =
							target === null
								? await session.dispatch("annotations.ink", { page: commit.page, author, strokes: [commit.points] })
								: await session.dispatch("annotations.inkStroke", { page: commit.page, id: target, stroke: commit.points })
						const id = result.created?.id ?? target

						// Put on another page than the one it was drawn on (the pages moved meanwhile): no stroke joins it, others
						// waiting still name the pages from before.
						const joinable = (result.created?.page ?? commit.page) === commit.page

						if (id !== null) store.setInk(joinable ? { page: commit.page, id, revision: result.state.revision } : null)

						return result
					})
				})

				return
			}
			case "markup": {
				// Hover: nothing is dragged, nothing changes.
				if (type === "move" && markup.drag === null) return

				const lines = textLinesOf()
				const step = markupPointer(markup, input, { quads: (_page, from, to) => quadsFromLines(lines, from, to) })
				const anchor = markup.drag?.anchor

				setMarkup(step.state)

				// The quads the editor marks come from its own text between the drag's ends; the draft's (the shown
				// text's) only decide that the drag went over text, or, with no text read, that it was a drag.
				const over =
					step.commit !== undefined ||
					(lines.length === 0 &&
						anchor !== undefined &&
						Math.hypot(input.point[0] - anchor[0], input.point[1] - anchor[1]) > TOOL_CLICK_SLOP)

				if (type === "up" && anchor !== undefined && over && context.editable) {
					const to = input.point

					made(context, store, (session, author) =>
						session.dispatch("annotations.markup", { page, author, kind: markup.kind, from: anchor, to })
					)
				}

				return
			}
			case "shape": {
				if (polyShape !== null) {
					const step = polyPointer(poly.state, input, tolerance)

					stepPoly(step.state)

					if (step.commit !== undefined) commitPoly(step.commit)

					return
				}

				const step = shapePointer(shape, input)
				setShape(step.state)

				if (step.commit !== undefined) commitShape(step.commit)

				return
			}
			case "measure": {
				if (measureKind === "distance") {
					const step = shapePointer(measureLine, input, false)

					setMeasureLine(step.state)

					if (step.commit?.kind === "Line") commitMeasure(step.commit.page, [step.commit.from, step.commit.to])

					return
				}

				const step = polyPointer(poly.state, input, tolerance)

				stepPoly(step.state)

				if (step.commit !== undefined) commitPoly(step.commit)

				return
			}
			case "stamp": {
				const step = rectToolPointer(rect, input, stampRect)

				setRect(step.state)

				if (step.commit !== undefined) placeStamp(step.commit)

				return
			}
			case "note":
				if (type === "up") placeNote(input.point)

				return
			case "attach":
				if (type === "up") placeAttachment(input.point)

				return
		}
	}

	// A touch's mouse events and click come after its end, on what is under it by then: with the overlay gone, a link or a
	// form field of the page. A tap that ended the tool has none. The listener stays on the element, which gets that
	// touch's end also once it is removed (React's root, where its own handlers are called, no longer does).
	useEffect(() => {
		rootRef.current?.addEventListener("touchend", event => {
			if (ended.current) event.preventDefault()
		})
	}, [])

	// --- Focus ---

	// The selected annotation while its button is there (not under another tool, nor while its page is read again).
	const focusable = mode === "select" && annotations.some(info => info.id === selected?.id) ? selected?.id : undefined

	// Selected other than by a press on it (placed, or shown again after a change), the annotation has the focus, so the
	// selection's keys and its Escape reach it; not while the user is at a field or control elsewhere.
	useLayoutEffect(() => {
		if (focusable === undefined) return

		const target = rootRef.current?.querySelector<HTMLElement>(`[data-annotation="${String(focusable)}"]`)

		if (target != null && pdfFocusFree(target)) target.focus({ preventScroll: true })
	}, [focusable])

	useLayoutEffect(() => pagesTakeFocus(rootRef.current), [])

	// --- Keyboard placement (Enter on the focused page or the page in view, arrows, Alt+arrows, Enter, Escape) ---

	const polyStepKey = (key: ToolKey, target: { readonly page: number; readonly box: PdfRect }): boolean => {
		const step = polyKey(poly.state, key, target)

		if (step.state === poly.state && step.commit === undefined) return false

		stepPoly(step.state)

		if (step.commit !== undefined) commitPoly(step.commit)

		return true
	}

	const onKey = useEffectEvent((key: ToolKey): boolean => {
		const target = { page, box: space.box }

		switch (mode) {
			case "textBox": {
				const step = textBoxKey(textBox, key, target, undefined, callout)

				if (step.state === textBox) return false

				stepTextBox(step)

				return true
			}
			case "shape": {
				if (polyShape !== null) return polyStepKey(key, target)

				const step = shapeKey(shape, key, target)

				if (step.state === shape) return false

				setShape(step.state)

				if (step.commit !== undefined) commitShape(step.commit)

				return true
			}
			case "measure": {
				if (measureKind !== "distance") return polyStepKey(key, target)

				const step = shapeKey(measureLine, key, target)

				if (step.state === measureLine) return false

				setMeasureLine(step.state)

				if (step.commit?.kind === "Line") commitMeasure(step.commit.page, [step.commit.from, step.commit.to])

				return true
			}
			case "stamp": {
				const step = rectToolKey(rect, key, target, stampRect)

				if (step.state === rect) return false

				setRect(step.state)

				if (step.commit !== undefined) placeStamp(step.commit)

				return true
			}
			case "note": {
				if (key.key !== "Enter") return false

				placeNote([(space.box[0] + space.box[2]) / 2, (space.box[1] + space.box[3]) / 2])

				return true
			}
			case "attach": {
				if (key.key !== "Enter") return false

				placeAttachment([(space.box[0] + space.box[2]) / 2, (space.box[1] + space.box[3]) / 2])

				return true
			}
			default:
				return false
		}
	})

	useEffect(() => store.listenKeys(page, key => onKey(key)), [store, page])

	// The page box the selection keys keep a nudge or resize inside.
	const [boxLeft, boxTop, boxRight, boxBottom] = space.box

	useEffect(() => {
		store.setPageBox(page, [boxLeft, boxTop, boxRight, boxBottom])
	}, [store, page, boxLeft, boxTop, boxRight, boxBottom])

	// Leaving the draw tool ends its drawing: the next one starts anew.
	useEffect(() => {
		if (mode !== "draw") return

		return () => {
			store.setInk(null)
		}
	}, [store, mode])

	// --- Selection actions (the popover) ---

	const restyle = (info: PdfAnnotationInfo, change: PdfAnnotationStyleChange): void => {
		if (info.locked || !context.editable) return

		const ref = { page: info.page, id: info.id }
		const { font } = change

		// Opacity leaves a text box's text as laid out; another face may wrap it to more lines.
		context.edit(async session =>
			info.type === "FreeText" && (font !== undefined || change.color !== undefined || change.width !== undefined)
				? session.dispatchText("annotations.style", {
						...ref,
						style: change,
						...(font === undefined ? {} : await grownRect(session, ref, { font }))
					})
				: session.dispatch("annotations.style", { ...ref, style: change })
		)
	}

	const remove = (info: PdfAnnotationInfo): void => {
		if (info.locked || !context.editable) return

		store.select(null)
		context.edit(session => session.dispatch("annotations.delete", { page: info.page, id: info.id }))
	}

	const comment = (info: PdfAnnotationInfo): void => {
		store.openComments(true)
		// The threads are the editor's: from the viewer, it starts (the panel reads them once it is there).
		context.swap.warm()

		// An annotation without a note yet: its first comment becomes its note.
		if (info.text === "" && info.type !== "Text" && context.editable && !info.locked)
			store.compose({ kind: "comment", ref: { page: info.page, id: info.id } })
	}

	// A double click on a text box edits its text in place (selection stays the tool).
	const editText = (info: PdfAnnotationInfo): void => {
		if (info.type !== "FreeText" || info.locked || !context.editable) return

		dropped.current = false
		store.select(null)
		openBox(info)
		setTextBox(textBoxEdit(info.page, info.id, info.rect, info.text))
	}

	// An existing annotation's accessible name: its kind, author and the start of its text.
	const labelOf = (info: PdfAnnotationInfo): string => {
		const label = annotationLabel(info)

		return t(label.key, { kind: t(label.kind), author: label.author, text: label.text })
	}

	// --- Drawing ---

	const draft: PdfToolDraft | null =
		mode === "draw" && ink.stroke?.page === page
			? { kind: "ink", stroke: ink.stroke }
			: mode === "markup" && markup.drag?.page === page
				? { kind: "quads", quads: markup.drag.quads }
				: mode === "shape" && shape.line?.page === page
					? { kind: "line", from: shape.line.from, to: shape.line.to }
					: mode === "measure" && measureLine.line?.page === page
						? { kind: "line", from: measureLine.line.from, to: measureLine.line.to }
						: vertexClosed !== null && poly.state.path?.page === page
							? { kind: "poly", points: polyDraftPoints(poly.state.path), closed: vertexClosed }
							: null
	// A callout's leader while it is placed or typed into, or while the select tool drags its anchor.
	const anchorDrag = mode === "select" && select.drag?.kind === "anchor" ? select.drag.anchor : undefined
	const leader =
		mode === "textBox"
			? textBoxAnchor(textBox)
			: anchorDrag !== undefined && selected !== null
				? { page: selected.page, rect: selected.rect, anchor: anchorDrag }
				: null
	const leaderDraft: PdfToolDraft | null = leader?.page === page ? { kind: "line", ...calloutLeader(leader.rect, leader.anchor) } : null
	const placed =
		mode === "shape"
			? polyShape === null
				? rectToolDraft(shape)
				: null
			: mode === "measure"
				? measureKind === "distance"
					? rectToolDraft(measureLine)
					: null
				: mode === "stamp"
					? rectToolDraft(rect)
					: mode === "textBox"
						? textBoxDraft(textBox)
						: null
	const placedDraft: PdfToolDraft | null =
		placed?.page !== page
			? null
			: mode === "shape" && shape.kind === "Circle"
				? { kind: "ellipse", rect: placed.rect }
				: { kind: "rect", rect: placed.rect }
	const placement =
		vertexClosed !== null
			? poly.state.placement
			: mode === "shape"
				? shape.placement
				: mode === "measure"
					? measureLine.placement
					: mode === "stamp"
						? rect.placement
						: mode === "textBox"
							? textBox.placement
							: null
	const editing = textBox.editing?.page === page ? textBox.editing : null
	const existing = editing?.id === undefined ? null : openedBox
	const read = engine && existing !== null ? annotations.find(info => info.id === editing?.id) : undefined

	// Opened from the viewer's annotations: the edit goes on, its text kept, on the box as the editor reads it.
	if (editing?.id !== undefined && read !== undefined && read !== openedBox) {
		const opened = textBoxEdit(page, editing.id, read.rect, editing.opened ?? editing.text)
		const look = textBoxLook(read)

		setOpenedBox(read)
		setTextBox(textBoxInput(opened, editing.text, rect => fitTextBox(rect, space.box, editing.text, look)))
	}

	const boxStyle = existing === null ? ANNOTATION_TEXT_STYLE : textBoxStyle(existing)
	const paper = existing === null ? null : textBoxPaper(existing)
	const boxLook =
		existing === null
			? { ...boxStyle, border: editing?.anchor === undefined ? 0 : CALLOUT_BORDER, anchor: editing?.anchor }
			: textBoxLook(existing)
	const frameRect = selected === null ? null : select.drag?.moved === true ? select.drag.rect : selected.rect
	const capturing = mode !== "select"
	const popoverBox = selected === null || select.drag !== null || mode !== "select" ? null : viewBox(space, selected.rect)
	const toolName = t(placementToolKey(mode, variant))
	const placing = mode === "textBox" || mode === "shape" || mode === "measure" || mode === "stamp" || mode === "note" || mode === "attach"

	// The placement's position, said in the editor's live region on every step.
	useAnnouncement(
		context.swap,
		placement?.page === page
			? t("previewPdfAnnotPlacement", {
					tool: toolName,
					x: Math.round(placement.rect[0]),
					y: Math.round(placement.rect[1]),
					width: Math.round(placement.rect[2] - placement.rect[0]),
					height: Math.round(placement.rect[3] - placement.rect[1])
				})
			: null
	)

	return (
		<div
			ref={rootRef}
			className={placing ? "absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-primary" : "absolute inset-0"}
			data-pdf-annotation-layer={mode}
			// A placing tool's page is a focusable target: Enter on it places on this page (the surface's keys go to the
			// focused page's layer).
			{...(placing
				? {
						role: "application",
						tabIndex: 0,
						"aria-label": t("previewPdfAnnotPlaceOnPage", { tool: toolName, page: page + 1 }),
						"aria-describedby": hintId
					}
				: {})}
			style={{
				pointerEvents: capturing ? "auto" : "none",
				touchAction: capturing ? "none" : undefined,
				cursor: handing ? "grab" : capturing ? "crosshair" : undefined
			}}
			onPointerDown={event => {
				onPointer("down", event)
			}}
			onPointerMove={event => {
				onPointer("move", event)
			}}
			onPointerUp={event => {
				onPointer("up", event)
			}}
			onPointerCancel={event => {
				onPointer("cancel", event)
			}}
			onLostPointerCapture={event => {
				if (pressed.current?.id === event.pointerId) pressed.current = null
			}}
		>
			<div
				className="absolute origin-center"
				style={pageLayerStyle(space)}
			>
				{mode === "select"
					? readingOrder(annotations).map(info => (
							// Each annotation is reachable from the keyboard in reading order: Enter or Space selects it
							// (then the selection's keys and its popover apply).
							<div
								key={info.id}
								ref={pagesTakeFocus}
								role="button"
								tabIndex={0}
								aria-label={labelOf(info)}
								aria-pressed={info.id === selected?.id}
								className="absolute rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-primary"
								data-annotation={info.id}
								data-annotation-type={info.type}
								onKeyDown={event => {
									if ((event.key !== "Enter" && event.key !== " ") || event.repeat) return

									event.preventDefault()
									event.stopPropagation()
									store.select(info)
								}}
								style={{
									...rectStyle(
										info.id === selected?.id
											? [
													info.rect[0] - tolerance,
													info.rect[1] - tolerance,
													info.rect[2] + tolerance,
													info.rect[3] + tolerance
												]
											: info.rect,
										space.box
									),
									pointerEvents: "auto",
									cursor: canMove(info) && context.editable ? "move" : "pointer"
								}}
								onDoubleClick={() => {
									editText(info)
								}}
							/>
						))
					: null}
				{draft === null ? null : (
					<PdfToolDraftOverlay
						draft={draft}
						box={space.box}
					/>
				)}
				{leaderDraft === null ? null : (
					<PdfToolDraftOverlay
						draft={leaderDraft}
						box={space.box}
					/>
				)}
				{placedDraft === null || placement !== null ? null : (
					<PdfToolDraftOverlay
						draft={placedDraft}
						box={space.box}
					/>
				)}
				{placement?.page === page ? (
					<PdfPlacementIndicator
						rect={placement.rect}
						box={space.box}
					/>
				) : null}
				{frameRect === null || selected === null ? null : (
					<PdfSelectionFrame
						rect={frameRect}
						box={space.box}
						handles={mode === "select" && canResize(selected) && context.editable}
					/>
				)}
				{mode === "select" && selected?.page === page && selected.anchor !== undefined && canMove(selected) && context.editable ? (
					<PdfAnchorHandle
						point={anchorDrag ?? selected.anchor}
						box={space.box}
					/>
				) : null}
				{editing === null ? null : (
					<span
						ref={pagesTakeFocus}
						className="contents"
						onPointerDown={event => {
							// The editor's own presses never reach the tool.
							event.stopPropagation()
						}}
						onKeyDown={event => {
							// An input method's Escape cancels its composition, not the box.
							if (event.key !== "Escape" || isImeKeydown(event.nativeEvent)) return

							event.preventDefault()
							event.stopPropagation()
							stepTextBox({ state: TEXT_BOX_IDLE })
						}}
					>
						<PdfTextBoxEditor
							rect={editing.rect}
							box={space.box}
							text={editing.text}
							size={boxStyle.size}
							scale={space.scale}
							color={boxStyle.color}
							align={boxStyle.align}
							fontFamily={textFontStack(boxStyle.font)}
							{...(paper === null ? {} : { background: paper })}
							label={t("previewPdfAnnotTextBoxEditor")}
							onInput={text => {
								setTextBox(textBoxInput(textBox, text, rect => fitTextBox(rect, space.box, text, boxLook)))
							}}
							onDone={() => {
								if (dropped.current) return

								stepTextBox(textBoxFinish(textBox))
							}}
						/>
					</span>
				)}
			</div>
			{popoverBox === null || selected === null ? null : (
				<div
					ref={pagesTakeFocus}
					className="absolute z-10 w-max"
					data-pdf-annotation-popover=""
					style={{ left: popoverBox.left, top: popoverBox.top + popoverBox.height + POPOVER_GAP_PX, pointerEvents: "auto" }}
					onPointerDown={event => {
						event.stopPropagation()
					}}
				>
					<PdfAnnotationPopover
						key={`${String(selected.page)}:${String(selected.id)}`}
						info={selected}
						onStyle={change => {
							restyle(selected, change)
						}}
						onComment={() => {
							comment(selected)
						}}
						onDelete={() => {
							remove(selected)
						}}
						{...(selected.type === "FileAttachment"
							? {
									downloadLabel: t("previewPdfAnnotAttachmentDownloadAny"),
									onDownload: () => {
										const download = (session: PdfEditSessionModel) =>
											downloadAttachmentTold(
												session,
												{ kind: "annotation", ref: { page: selected.page, id: selected.id } },
												{
													failed: t("previewPdfAnnotAttachmentFailed"),
													missing: t("previewPdfAnnotAttachmentMissing")
												}
											)

										// The swap follows the pages for changes only, not for reads.
										context.edit(context.pages?.follow(download) ?? download, undefined, "read")
									}
								}
							: {})}
					/>
				</div>
			)}
			{placing ? (
				<span
					id={hintId}
					hidden
				>
					{t("previewPdfAnnotPlacementHint")}
				</span>
			) : null}
		</div>
	)
}
