import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Slice } from "prosemirror-model"
import type { Transaction } from "prosemirror-state"
import { ReplaceStep } from "prosemirror-transform"
import { EditorView } from "prosemirror-view"
import {
	backspaceAtStart,
	caretRunProps,
	changeLevel,
	deleteAtEnd,
	effectiveRunProps,
	horizontalMove,
	insertLineBreak,
	moveParagraphs,
	pastedSlice,
	plainTextSlice,
	selectAllText,
	splitParagraph,
	tabKey,
	wordAt,
	type PastedElement,
	type TextCommand
} from "../../../../core/presentation/edit/commands/text"
import { PresentationError, type PresentationRefusal, type RunProps, type ShapeRef } from "../../../../core/presentation/model"
import type { SlideRender, TextPage } from "../../../../core/presentation/output"
import type { TextMeasurer } from "../../../../core/text/index"
import type { SpellingChecker } from "../../../../core/spelling/checker"
import { TextSpelling, type TextSpellingOptions, type TextSpellingScope } from "../../../../core/presentation/text/spelling"
import { canMeasureOffscreen, canvasMeasurer, offscreenMeasurer, type CanvasContextLike } from "../../../../dom/canvasMeasurer"
import type { PresentationSessionApi } from "../../../../dom/presentation/protocol"
import { paintPage, patchPage } from "../../../docx/paint/page"
import { deleteBeforeComposition, deleteSelectionKey, inputTransaction } from "../../../docx/edit/input"
import { safeClipboardHtml } from "../../../docx/edit/clipboard"
import { isSelectAllKey } from "../../../shared/selectAllKey"
import { nearestScroll, revealRect, type ClientBox } from "../reveal"
import { TextEditController } from "./controller"
import { applePlatform, type TextEditing, type TypedAhead } from "./editing"
import { pendingInsertion, TextEcho } from "./echo"
import { defaultTextBindings, formatKey, textKeyCommand, type TextKeyBindings, type TextKeyCommand } from "./keys"
import { measureCacheFor, type CaretBox } from "./layoutMap"
import { cellNavigation, cellToCome, placeholderNavigation, type CellMove, type TextNavigation } from "./navigate"
import { spellingPaths } from "./spelling"

// The body being edited on the slide: the worker's TextPage painted under the shape's text matrix, the caret and the
// selection drawn over it from the transferred layout, and an invisible ProseMirror view that holds focus and takes
// all input (keys, beforeinput, IME composition, clipboard). The view's own DOM is never shown; it is moved so its
// native caret sits on the painted one, where input methods anchor their candidate windows (the docx sink's way).
// Mounted in SlideView's overlay (screen px of the slide frame); `scale` is the slide's. Hit testing measures on an
// OffscreenCanvas where there is one, the realm kind the worker lays out in (Firefox's <canvas> measures differently).

export interface TextEditorLabels {
	// The editing area's accessible name.
	readonly editor: string
}

// The app's spellchecker and the user's proofing options: the body's misspelled and repeated words are marked, and
// the host's context menu finds them with textSpellingMenu. Without it nothing is checked. The host keeps the checker
// open (SpellingChecker.open) and one scope for as long as the deck is: a body opens and closes on every edit.
export interface PresentationTextSpelling {
	readonly checker: SpellingChecker
	readonly options?: Omit<TextSpellingOptions, "timers" | "delayMs" | "scope">
	// The deck's ignored words, shared by its bodies.
	readonly scope?: TextSpellingScope
}

export interface PresentationTextEditorProps {
	readonly session: PresentationSessionApi
	readonly shape: ShapeRef
	readonly scale: number
	readonly editing: TextEditing
	readonly labels: TextEditorLabels
	// The slide in view (its painted text of this shape is hidden while editing).
	readonly render?: SlideRender
	readonly readOnly?: boolean
	// Where a click lands first, in slide px (the click that opened the body).
	readonly at?: { readonly x: number; readonly y: number }
	// The body opens with all its text selected (Enter on a shape selected as an object); `at` wins when both are set.
	readonly selectAll?: boolean
	// The body opens to show something in it (find's match): focus and keys stay where they are.
	readonly leaveFocus?: boolean
	readonly onExit: () => void
	// Another body to open (a table's next cell, the next placeholder): this one is closed, its text sent, first.
	// Without it the cell and placeholder keys do what they do in any body.
	readonly onNavigate?: (to: TextNavigation) => void
	readonly onRefused: (reason: PresentationRefusal) => void
	// Cmd (Apple platforms) or Ctrl as the shortcut modifier.
	readonly apple?: boolean
	// What carets are measured with: this realm's OffscreenCanvas (or <canvas>) by default.
	readonly measurer?: TextMeasurer
	// The rebindable keys as the app's keymap resolves them (PowerPoint's for the platform by default).
	readonly bindings?: TextKeyBindings
	readonly spelling?: PresentationTextSpelling
}

// A place in the body's page (TextPage px).
interface PagePoint {
	readonly x: number
	readonly y: number
}

const SVG = "http://www.w3.org/2000/svg"

let mainMeasurer: TextMeasurer | undefined

function measurer(): TextMeasurer {
	if (mainMeasurer !== undefined) return mainMeasurer

	if (canMeasureOffscreen(globalThis)) {
		try {
			mainMeasurer = offscreenMeasurer(globalThis)

			return mainMeasurer
		} catch {
			// No 2D context on an OffscreenCanvas here: a <canvas> one.
		}
	}

	const context = document.createElement("canvas").getContext("2d") as CanvasContextLike | null

	if (context === null) throw new PresentationError("unsupported", "no canvas to measure with")

	mainMeasurer = canvasMeasurer(context)

	return mainMeasurer
}

function invert(m: readonly number[]): number[] | undefined {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m
	const det = a * d - b * c

	if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return undefined

	return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]
}

function apply(m: readonly number[], x: number, y: number): { x: number; y: number } {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m

	return { x: a * x + c * y + e, y: b * x + d * y + f }
}

// A worker call's refusal as the page receives it: a PresentationError, or an error carrying its reason.
function refusalOf(error: unknown): PresentationRefusal {
	if (error instanceof PresentationError) return error.reason

	const reason = typeof error === "object" && error !== null ? (error as { readonly reason?: unknown }).reason : undefined

	return typeof reason === "string" ? (reason as PresentationRefusal) : "failed"
}

// Typing: plain replacements with no paste or drop behind them (they coalesce into one undo step).
function isTyping(tr: Transaction): boolean {
	return (
		tr.docChanged &&
		tr.getMeta("uiEvent") === undefined &&
		tr.steps.every(step => step instanceof ReplaceStep && step.slice.content.childCount <= 1)
	)
}

const insertTab: TextCommand = (state, dispatch) => {
	dispatch?.(state.tr.insertText("\t").scrollIntoView())

	return true
}

// What a painted page's line looks name by index: equal keys keep every index's meaning.
function tablesKey(page: TextPage): string {
	return JSON.stringify([page.styles, page.paints, page.strokes, page.textEffects, page.decorations, page.links])
}

function sameBody(a: ShapeRef, b: ShapeRef): boolean {
	return a.slide === b.slide && a.id === b.id && a.cell?.row === b.cell?.row && a.cell?.col === b.cell?.col
}

function modifier(event: KeyboardEvent, apple: boolean): boolean {
	return apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

export function PresentationTextEditor({
	session,
	shape,
	scale,
	editing,
	labels,
	render,
	readOnly,
	at,
	selectAll,
	leaveFocus,
	onExit,
	onNavigate,
	onRefused,
	apple: appleProp,
	measurer: measurerProp,
	bindings: bindingsProp,
	spelling: spellingProp
}: PresentationTextEditorProps) {
	const apple = appleProp ?? applePlatform()
	const bindings = bindingsProp ?? defaultTextBindings(apple)
	const rootRef = useRef<HTMLDivElement | null>(null)
	const boxRef = useRef<HTMLDivElement | null>(null)
	const pageRef = useRef<HTMLDivElement | null>(null)
	const marksRef = useRef<HTMLDivElement | null>(null)
	const spellingRef = useRef<HTMLDivElement | null>(null)
	// Draws the spelling marks again when the layout or the scale changed (set while the body is checked).
	const drawSpelling = useRef<(() => void) | undefined>(undefined)
	const sinkRef = useRef<HTMLDivElement | null>(null)
	const [controller, setController] = useState<TextEditController | undefined>(undefined)
	// Draws the body again (a new scale moves the box, the caret and the sink with it).
	const redraw = useRef<(() => void) | undefined>(undefined)
	// Goes on with the keys that waited for the slide to show this body's cell.
	const resume = useRef<(() => void) | undefined>(undefined)
	const latest = useRef({
		onExit,
		onRefused,
		onNavigate,
		render,
		shape,
		scale,
		readOnly: readOnly === true,
		leaveFocus: leaveFocus === true,
		bindings
	})
	// The first caret's place (or the whole text selected): read once, when the body opens.
	const firstAt = useRef<{ readonly x: number; readonly y: number } | "all" | undefined>(at ?? (selectAll === true ? "all" : undefined))

	latest.current = {
		onExit,
		onRefused,
		onNavigate,
		render,
		shape,
		scale,
		readOnly: readOnly === true,
		leaveFocus: leaveFocus === true,
		bindings
	}

	// The seed: once per mounted body. Keys typed from now until the view is ready are held, then typed into the body.
	useEffect(() => {
		let cancelled = false
		let made: TextEditController | undefined

		// Escape before the body is ready gives the open up, as it would close the ready editor.
		editing.expect({
			onCancel: () => latest.current.onExit(),
			anchor: rootRef.current,
			keys: { bindings: latest.current.bindings, apple },
			shape,
			leaveFocus: latest.current.leaveFocus
		})

		session.textSeed(shape).then(
			seed => {
				if (cancelled) return

				try {
					made = new TextEditController(
						session,
						seed,
						measureCacheFor(measurerProp ?? measurer()),
						reason => latest.current.onRefused(reason),
						nearest => {
							const { onNavigate: navigateTo, onExit: leave } = latest.current

							if (nearest !== undefined && navigateTo !== undefined) {
								navigateTo({ kind: "open", shape: nearest })

								return
							}

							const root = rootRef.current

							// Focus in the body goes back to the slide's canvas (Mod+Z there goes on).
							if (root?.contains(root.ownerDocument.activeElement) === true)
								root.closest(".fo-slide-frame")
									?.querySelector<HTMLElement>("[data-fo-shape-edit]")
									?.focus({ preventScroll: true })

							leave()
						}
					)
				} catch (error) {
					latest.current.onRefused(error instanceof PresentationError ? error.reason : "unsupported")
					latest.current.onExit()

					return
				}

				editing.set(made)
				setController(made)
			},
			(error: unknown) => {
				if (cancelled) return

				const reason = refusalOf(error)

				// The body is gone (an undo took the notes away meanwhile; a cell deleted or merged away is unsupported): the
				// editor closes, and nothing was refused.
				if (reason !== "notFound" && !(reason === "unsupported" && shape.cell !== undefined)) latest.current.onRefused(reason)

				latest.current.onExit()
			}
		)

		return () => {
			cancelled = true

			// Closed before it was ready: nothing to type the held keys into.
			if (made === undefined) editing.drop()

			if (made !== undefined) {
				const closing = made

				if (editing.active === closing) editing.set(undefined)

				void closing.close()
			}
		}
	}, [session, shape, editing, measurerProp])

	// The shape's painted text (or its empty placeholder's prompt) on the slide is hidden while its body is edited here
	// (every new render paints it again). Its layers are the slide's own: a layout's or master's layer names its own node.
	useLayoutEffect(() => {
		const frame = rootRef.current?.closest(".fo-slide-frame")

		if (frame === null || frame === undefined || render === undefined) return

		const hidden = new Set<HTMLElement>()
		let cancelled = false
		const hide = (): void => {
			render.layers.forEach((layer, index) => {
				if (layer.shape.slide !== shape.slide || layer.shape.id !== shape.id) return
				if (layer.text === undefined && layer.prompt === undefined) return
				// A table cell's body hides that cell's text only.
				if (shape.cell !== undefined && (layer.cell?.[0] !== shape.cell.row || layer.cell[1] !== shape.cell.col)) return

				const at = `.fo-slide-content [data-fo-layer="${String(index)}"]`
				const painted = frame.querySelector<HTMLElement>(`${at} > .fo-slide-text, ${at} > .fo-slide-prompt`)

				if (painted === null) return

				painted.style.visibility = "hidden"
				hidden.add(painted)
			})
		}

		hide()
		// The slide view paints a new render in its own layout effect, after this one (a parent's runs after its
		// child's): its layers are hidden once the commit is done, before the frame paints.
		queueMicrotask(() => {
			if (!cancelled) hide()
		})

		return () => {
			cancelled = true

			for (const painted of hidden) painted.style.visibility = ""
		}
	}, [render, shape])

	// The input sink and the painting, driven by the controller.
	useEffect(() => {
		const sink = sinkRef.current
		const box = boxRef.current
		const pageHost = pageRef.current
		const marks = marksRef.current
		const root = rootRef.current

		if (controller === undefined || sink === null || box === null || pageHost === null || marks === null || root === null) return

		const document = sink.ownerDocument
		const caret = document.createElement("div")
		let paintedPage = controller.page
		let painted = paintPage(controller.page.page, { document, tables: controller.page, paints: controller.page })
		let paintedTables = tablesKey(controller.page)
		const echo = new TextEcho()
		let offsetX = 0
		let offsetY = 0
		let blink: Animation | undefined
		// The sink is aligned once per frame, where the browser lays out anyway (it reads layout).
		let aligning = 0
		// The selection's head as last drawn (TextPage px), and whether the view is still to scroll to it.
		let headBox: CaretBox | undefined
		let revealing = false
		const frames = document.defaultView

		caret.className = "fo-text-caret"
		caret.style.cssText = "position:absolute;width:1px;pointer-events:none"
		pageHost.replaceChildren(painted.root)

		const run = (command: TextCommand, typing = false): boolean => !latest.current.readOnly && controller.run(command, typing)
		const defaults = (): typeof controller.defaults => controller.defaults
		// Found now: a body left for another one is gone before that one opens.
		const frame = root.closest(".fo-slide-frame")
		const focusSlide = (): void => {
			frame?.querySelector<HTMLElement>("[data-fo-shape-edit]")?.focus({ preventScroll: true })
		}
		const exit = (): void => {
			// The slide's canvas takes focus back (its shape stays selected; a second Escape is the canvas's).
			focusSlide()
			void controller.close().then(() => latest.current.onExit())
		}
		// Keys held while this body opened and not typed into it yet.
		let ahead: TypedAhead[] = []
		let leaving = false
		// Set once a Tab, and what was pressed after it, waits for a render that shows this cell: whether they still do.
		let waiting: (() => boolean) | undefined
		const waitForCell = (back: boolean): boolean => {
			if (!cellToCome(latest.current.render, latest.current.shape)) return false

			waiting = editing.carry([{ kind: "tab", back }, ...ahead.splice(0)], {
				onCancel: exit,
				keys: { bindings: latest.current.bindings, apple }
			})

			return true
		}
		// Leaves this body for another one, its text sent first; false when there is nowhere to go. One key leaves it: what
		// is pressed after that is held for the other body.
		const navigate = (to: TextNavigation | undefined): boolean => {
			const host = latest.current.onNavigate

			if (to === undefined || host === undefined || (to.kind !== "open" && latest.current.readOnly)) return false
			if (leaving) return true

			const from = latest.current.shape
			let givenUp = false
			let asked = false

			leaving = true
			waiting = undefined
			editing.carry(ahead.splice(0), {
				onCancel: () => {
					givenUp = true

					// The row or slide is being added: its body does not open when it comes.
					if (asked) editing.giveUp(shape => (to.kind === "addSlide" ? shape.slide !== from.slide : sameBody(shape, to.shape)))

					focusSlide()
					latest.current.onExit()
				},
				keys: { bindings: latest.current.bindings, apple }
			})
			void controller.close().then(() => {
				if (givenUp) return

				asked = true
				host(to)
			})

			return true
		}
		const cellKey = (move: CellMove): boolean =>
			latest.current.shape.cell !== undefined &&
			latest.current.onNavigate !== undefined &&
			navigate(cellNavigation(latest.current.render, latest.current.shape, move))
		const bound = (command: TextKeyCommand): boolean => {
			const format = formatKey(command)

			if (format !== undefined) return run(format(defaults())) || true

			switch (command) {
				case "lineBreak":
					return run(insertLineBreak) || true
				case "levelDown":
				case "levelUp":
					return run(tabKey(command === "levelDown" ? 1 : -1, defaults())) || true
				case "link":
					return (!latest.current.readOnly && editing.requestLink()) || true
				case "promote":
				case "demote":
					return run(changeLevel(command === "demote" ? 1 : -1, defaults())) || true
				case "moveParagraphUp":
				case "moveParagraphDown":
					return run(moveParagraphs(command === "moveParagraphDown" ? 1 : -1)) || true
				case "nextPlaceholder":
					return navigate(placeholderNavigation(latest.current.render, latest.current.shape)) || true
				case "undo":
				case "redo":
					void controller.step(command)

					return true
				default:
					return true
			}
		}

		const keymap = (event: KeyboardEvent): boolean => {
			const mod = modifier(event, apple)
			const key = event.key

			if (key === "Escape") {
				exit()

				return true
			}

			// In a table cell Tab and Shift+Tab go to the next and previous cell, over the level keys; a tab character is
			// Ctrl+Tab (Option+Shift+Tab on a Mac).
			if (key === "Tab" && latest.current.shape.cell !== undefined && latest.current.onNavigate !== undefined && !event.metaKey) {
				const tab = apple ? event.altKey && event.shiftKey && !event.ctrlKey : event.ctrlKey && !event.altKey && !event.shiftKey

				if (tab) return run(insertTab) || true
				if (!event.ctrlKey && !event.altKey)
					return waitForCell(event.shiftKey) || cellKey(event.shiftKey ? "previous" : "next") || true
			}

			// The rebindable keys first: some are arrows (Alt+Shift+arrows promote, demote and move paragraphs).
			const command = event.isComposing ? undefined : textKeyCommand(event, latest.current.bindings, apple)

			if (command !== undefined) return bound(command)

			if (key === "ArrowLeft" || key === "ArrowRight") {
				const direction = key === "ArrowRight" ? 1 : -1
				const rtl = controller.rtl

				// Cmd+Arrow on Apple platforms: the line's edge.
				if (apple && event.metaKey) {
					const state = controller.state
					const edge = (direction === 1) !== rtl ? "end" : "start"
					const next = controller.map.lineEdge(state.selection.head, edge, controller.beforeWrap)

					controller.setSelection(event.shiftKey ? state.selection.anchor : next, next, edge === "end", true)

					return true
				}

				const word = apple ? event.altKey : event.ctrlKey

				return controller.run(horizontalMove(rtl ? (-direction as 1 | -1) : direction, word ? "word" : "char", event.shiftKey))
			}

			if (mod && isSelectAllKey(event)) return run(selectAllText) || true

			if (mod) return false

			if (key === "Enter" && !event.isComposing) return run(splitParagraph)
			// Tab with its level keys bound elsewhere: a tab character.
			if (key === "Tab") return (!event.shiftKey && run(insertTab)) || true

			if (key === "Backspace" && !event.altKey && !event.ctrlKey && !event.metaKey) {
				const state = controller.state
				const tr = deleteSelectionKey(state)

				if (tr !== null) {
					if (!latest.current.readOnly) controller.dispatch(tr, true)

					return true
				}

				return run(backspaceAtStart(defaults()), true)
			}

			if (key === "Delete" && !event.altKey && !event.ctrlKey && !event.metaKey) {
				const tr = deleteSelectionKey(controller.state)

				if (tr !== null) {
					if (!latest.current.readOnly) controller.dispatch(tr, true)

					return true
				}

				return run(deleteAtEnd, true)
			}

			if ((key === "ArrowUp" || key === "ArrowDown") && !mod) {
				const state = controller.state
				const head = state.selection.head
				const { map, beforeWrap } = controller
				const direction = key === "ArrowUp" ? -1 : 1
				const goal = controller.goalX ?? map.caret(head, beforeWrap)?.x ?? 0
				const target = map.lineMove(head, direction, goal, beforeWrap)

				// Past a table cell's first or last line: the cell above or below.
				if (target === undefined && !event.shiftKey && !event.altKey && cellKey(key === "ArrowUp" ? "up" : "down")) return true

				const next = target ?? (key === "ArrowUp" ? 1 : state.doc.content.size - 1)

				controller.setSelection(
					event.shiftKey ? state.selection.anchor : next,
					next,
					map.endsLine(next, map.lineAtPos(head, beforeWrap) + direction),
					true
				)
				controller.goalX = goal

				return true
			}

			if ((key === "Home" || key === "End") && !mod) {
				const state = controller.state
				const next = controller.map.lineEdge(state.selection.head, key === "Home" ? "start" : "end", controller.beforeWrap)

				controller.setSelection(event.shiftKey ? state.selection.anchor : next, next, key === "End", true)

				return true
			}

			return false
		}

		const view = new EditorView(
			{ mount: sink },
			{
				state: controller.state,
				attributes: { "aria-label": labels.editor, "aria-multiline": "true", role: "textbox", spellcheck: "false" },
				editable: () => !latest.current.readOnly,
				dispatchTransaction: tr => {
					if (tr.docChanged && latest.current.readOnly) return

					// The view's state is the controller's: positions match step for step.
					controller.dispatch(tr, isTyping(tr))
				},
				handleKeyDown: (_view, event) => {
					if (isImeKeydown(event)) return false
					if (event.key !== "ArrowUp" && event.key !== "ArrowDown") controller.goalX = undefined

					return keymap(event)
				},
				handleDOMEvents: {
					beforeinput: (_view, event) => {
						// The browser's own undo and redo (a key the body's undo and redo were moved off): never the view's DOM.
						// The history is the worker's, stepped by the keys bound to it.
						if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
							event.preventDefault()

							return true
						}

						const tr = inputTransaction(view, controller.state, event)

						if (tr === undefined) return false

						event.preventDefault()

						if (!latest.current.readOnly) controller.dispatch(tr, true)

						return true
					},
					compositionstart: () => {
						const tr = deleteBeforeComposition(controller.state)

						if (tr !== null && !latest.current.readOnly) controller.dispatch(tr, true)

						return false
					},
					blur: () => {
						void controller.flush()

						return false
					}
				},
				handlePaste: (_view, event) => {
					if (latest.current.readOnly) return true

					const data = event.clipboardData
					const html = data?.getData("text/html") ?? ""
					const text = data?.getData("text/plain") ?? ""
					const state = controller.state
					const base: RunProps = caretRunProps(state)
					let slice: Slice = Slice.empty

					if (html !== "") {
						const safe = safeClipboardHtml(html)
						const Parser: unknown = Reflect.get(globalThis, "DOMParser")

						if (safe !== "" && typeof Parser === "function") {
							const parsed = new (Parser as new () => DOMParser)().parseFromString(`<body>${safe}</body>`, "text/html")

							slice = pastedSlice(parsed.body as unknown as PastedElement, base, state.selection)
						}
					}

					if (slice.size === 0 && text !== "") slice = plainTextSlice(text, base, state.selection)
					if (slice.size === 0) return true

					controller.dispatch(state.tr.replaceSelection(slice).scrollIntoView().setMeta("uiEvent", "paste"))

					return true
				},
				// The view scrolls to the painted caret; the hidden one is still where it was before this change.
				handleScrollToSelection: () => {
					revealing = true
					scheduleAlign()

					return true
				},
				// Drops are not taken (pictures and files belong to the slide).
				handleDrop: () => true
			}
		)

		// The selection's head as last drawn, in client px (its caret's box, or where the caret would be).
		const headRect = (): ClientBox | undefined => {
			if (headBox === undefined) return undefined

			const from = root.getBoundingClientRect()
			const s = latest.current.scale
			const { x, top, height } = headBox
			const width = Math.max(1, 1 / Math.max(0.01, s))
			const corners = [
				apply(controller.matrix, x, top),
				apply(controller.matrix, x + width, top),
				apply(controller.matrix, x, top + height),
				apply(controller.matrix, x + width, top + height)
			]
			const xs = corners.map(corner => from.left + corner.x * s)
			const ys = corners.map(corner => from.top + corner.y * s)

			return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
		}

		// Moves the sink so its native caret is on the painted one (input method windows anchor there). The sink itself shows
		// the line of its caret, so the browser, which scrolls to a caret that was typed at, finds it in view.
		const align = (rect: ClientBox): void => {
			const head = view.state.selection.head
			const lineHeight = Math.max(8, Math.round(rect.bottom - rect.top))
			let coords: { left: number; top: number; bottom: number }

			sink.style.fontSize = `${String(Math.round((lineHeight / 1.2) * 10) / 10)}px`
			sink.style.lineHeight = `${String(lineHeight)}px`

			try {
				coords = view.coordsAtPos(head)

				const shown = sink.getBoundingClientRect()
				const hidden = nearestScroll(coords.top - shown.top, coords.bottom - shown.top, shown.height)

				if (hidden !== 0) {
					sink.scrollTop += hidden
					coords = view.coordsAtPos(head)
				}
			} catch {
				return
			}

			const dx = rect.left - coords.left
			const dy = rect.top - coords.top

			if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return

			offsetX += dx
			offsetY += dy
			sink.style.transform = `translate(${String(Math.round(offsetX * 10) / 10)}px,${String(Math.round(offsetY * 10) / 10)}px)`
		}

		const settle = (): void => {
			const rect = headRect()

			if (rect !== undefined) align(rect)
			if (!revealing) return

			// Now to the head as drawn, and once more when the layout of the text as it is has been drawn.
			if (controller.mapDoc === controller.state.doc) revealing = false
			if (rect !== undefined) revealRect(root, rect)
		}

		const scheduleAlign = (): void => {
			if (aligning !== 0) return
			if (frames === null || typeof frames.requestAnimationFrame !== "function") {
				settle()

				return
			}

			aligning = frames.requestAnimationFrame(() => {
				aligning = 0
				settle()
			})
		}

		// The caret is drawn in the colour of the text it types (PowerPoint's): a plain colour the run at the caret writes
		// (a colour picked before typing shows at once), else the painted colour of the text beside it, which the worker
		// resolved through the body's defaults and the theme; black when nothing names one.
		const caretColor = (head: number): string => {
			const state = controller.state
			const fill = effectiveRunProps(caretRunProps(state), state.selection.$from.parent, controller.defaults).fill

			if (
				fill !== undefined &&
				fill !== "none" &&
				fill.kind === "solid" &&
				fill.color.kind === "srgb" &&
				(fill.color.mods?.length ?? 0) === 0
			) {
				return `#${fill.color.rgb}`
			}

			// A line without text (an empty paragraph) takes the body's first style: an empty body's paragraph mark.
			const styles = controller.page.styles
			const color = (styles[controller.map.styleAt(head, controller.beforeWrap)] ?? styles[0])?.color ?? ""

			return color === "" ? "#000" : `#${color}`
		}

		const draw = (): void => {
			// The echo of typing the worker has not laid out yet is drawn again from scratch on every draw.
			echo.restore()

			if (controller.page !== paintedPage) {
				const page = controller.page
				const tables = tablesKey(page)
				const context = { document, tables: page, paints: page }

				// Only the lines that look different are painted again while the style tables are the same (line looks
				// name styles by index).
				if (tables === paintedTables) {
					painted = patchPage(painted, page.page, context).painted
				} else {
					painted = paintPage(page.page, context)
					pageHost.replaceChildren(painted.root)
					paintedTables = tables
				}

				paintedPage = page
			}

			const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = controller.matrix
			const s = latest.current.scale

			box.style.transform = `matrix(${String(a * s)},${String(b * s)},${String(c * s)},${String(d * s)},${String(e * s)},${String(f * s)})`
			box.style.width = `${String(controller.page.page.width)}px`
			box.style.height = `${String(controller.page.page.height)}px`

			const state = controller.state
			const selection = state.selection
			// Positions of the state map onto the layout of the document it was built from; while a newer layout is in
			// flight the caret is placed on the older one, clamped.
			const size = controller.mapDoc.content.size
			const head = Math.min(selection.head, size)
			const boxes = selection.empty ? [] : controller.map.selection(Math.min(selection.from, size), Math.min(selection.to, size))
			const children: HTMLElement[] = []

			for (const item of boxes) {
				const mark = document.createElement("div")

				mark.style.cssText = `position:absolute;left:${String(item.x)}px;top:${String(item.top)}px;width:${String(item.width)}px;height:${String(item.height)}px;background:rgba(56,132,255,0.32);pointer-events:none`
				children.push(mark)
			}

			const typed = selection.empty ? pendingInsertion(controller.mapDoc, state.doc) : undefined
			const echoed = typed === undefined || typed.end !== selection.head ? undefined : controller.map.echo(typed.pos, typed.text)
			const place =
				echoed !== undefined &&
				echo.apply(painted, echoed.paragraph, echoed.offset, typed?.text ?? "", controller.map.texts[echoed.paragraph] ?? "")
					? echoed.caret
					: controller.map.caret(head, controller.beforeWrap)

			headBox = place

			if (place !== undefined && selection.empty) {
				caret.style.left = `${String(place.x)}px`
				caret.style.top = `${String(place.top)}px`
				caret.style.height = `${String(place.height)}px`
				caret.style.width = `${String(Math.max(1, 1 / Math.max(0.01, s)))}px`
				caret.style.background = caretColor(head)
				children.push(caret)
			}

			marks.replaceChildren(...children)

			if (view.state !== controller.state) view.updateState(controller.state)

			// The caret shows at once after any change, then blinks.
			if (selection.empty) {
				if (blink === undefined && typeof caret.animate === "function") {
					blink = caret.animate([{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }], {
						duration: 1060,
						iterations: Infinity,
						delay: 500
					})
					blink.finished.catch(() => undefined)
				} else if (blink !== undefined) {
					blink.currentTime = 0
				}
			}

			scheduleAlign()
			drawSpelling.current?.()
		}

		// Pointer: positions come from the painted layout, never from the sink's own text. The mouse selects through its
		// mouse events (their `detail` counts the double and triple clicks); a finger or a pen drags a selection through
		// pointer events captured on the box, whose taps still arrive as compatibility mouse events and count clicks there.
		// Over the open body (its box takes no touch panning) a finger selects text instead of scrolling or zooming the page.
		const pagePoint = (event: MouseEvent): PagePoint | undefined => {
			const frame = root.getBoundingClientRect()
			const inverse = invert(controller.matrix)
			const s = latest.current.scale

			if (inverse === undefined || s <= 0) return undefined

			return apply(inverse, (event.clientX - frame.left) / s, (event.clientY - frame.top) / s)
		}
		let dragging = false
		let anchor = 0
		// The touch or pen pointer dragging a selection, while one does.
		let pointer: number | undefined

		// Selects from `from` (or only puts the caret) to the place nearest `point`, on the line pointed at; that place.
		const selectTo = ({ x, y }: PagePoint, from?: number): number => {
			const map = controller.map
			const to = map.posAt(x, y)
			const caret = from === undefined || from === to
			const head = caret ? map.posAt(x, y, true) : to

			controller.setSelection(caret ? head : from, head, map.endsLine(head, map.lineAt(x, y)))

			return to
		}

		const startDrag = (event: MouseEvent, point: PagePoint): void => {
			const from = event.shiftKey ? controller.state.selection.anchor : undefined

			controller.goalX = undefined

			const pos = selectTo(point, from)

			anchor = from ?? pos
			view.focus()
		}

		const dragTo = (event: MouseEvent): void => {
			const point = pagePoint(event)

			if (point !== undefined) selectTo(point, anchor)
		}

		const onMouseDown = (event: MouseEvent): void => {
			if (event.button !== 0) return

			const point = pagePoint(event)

			if (point === undefined) return

			event.preventDefault()
			event.stopPropagation()

			const pos = controller.map.posAt(point.x, point.y, true)
			const clicks = event.detail

			if (clicks === 2 || clicks === 3) {
				const $pos = controller.state.doc.resolve(Math.min(pos, controller.state.doc.content.size))

				if (clicks === 3) {
					controller.setSelection($pos.start(1), $pos.end(1))
				} else {
					const { from, to } = wordAt($pos, controller.map.pointsBefore(pos, point.x, point.y))

					controller.setSelection(from, to)
				}

				// A pen's double or triple tap, its mouse press inside the contact: the rest of the contact keeps the word or
				// paragraph instead of dragging from the anchor.
				pointer = undefined
				view.focus()

				return
			}

			// A pen's own mouse events while its pointer drags: the pointer places the selection.
			if (pointer !== undefined) {
				view.focus()

				return
			}

			dragging = true
			startDrag(event, point)
		}

		const onMouseMove = (event: MouseEvent): void => {
			if (dragging) dragTo(event)
		}

		const onMouseUp = (): void => {
			dragging = false
		}

		// A context menu over the body: where it was asked for, for the host's menu (a marked word's suggestions). A
		// press outside the selection moves the caret there first, as PowerPoint does.
		const onContextMenu = (event: MouseEvent): void => {
			const point = pagePoint(event)

			controller.menuAt = undefined

			if (point === undefined || controller.mapDoc !== controller.state.doc) return

			// Where the caret would be drawn, as a press there places it.
			const pos = controller.map.posAt(point.x, point.y, true)
			const selection = controller.state.selection

			if (pos < selection.from || pos > selection.to) selectTo(point)

			controller.menuAt = { event, pos, readOnly: latest.current.readOnly }
		}

		const onPointerDown = (event: PointerEvent): void => {
			if (!event.isPrimary) return

			// A new primary press ends any earlier drag, so a pointer whose up never reached the box cannot stick.
			pointer = undefined

			if (event.pointerType === "mouse" || event.button !== 0) return

			const point = pagePoint(event)

			if (point === undefined) return

			pointer = event.pointerId

			try {
				box.setPointerCapture(event.pointerId)
			} catch {
				// The pointer is already gone: its up ends the drag.
			}

			startDrag(event, point)
		}

		const onPointerMove = (event: PointerEvent): void => {
			if (event.pointerId === pointer) dragTo(event)
		}

		const onPointerEnd = (event: PointerEvent): void => {
			if (event.pointerId === pointer) pointer = undefined
		}

		box.addEventListener("mousedown", onMouseDown)
		box.addEventListener("contextmenu", onContextMenu)
		document.addEventListener("mousemove", onMouseMove)
		document.addEventListener("mouseup", onMouseUp)
		box.addEventListener("pointerdown", onPointerDown)
		box.addEventListener("pointermove", onPointerMove)
		box.addEventListener("pointerup", onPointerEnd)
		box.addEventListener("pointercancel", onPointerEnd)

		const unsubscribe = controller.subscribe(draw)

		redraw.current = draw
		draw()

		const at = firstAt.current

		firstAt.current = undefined

		// Enter on the shape: its whole text selected, so what is typed ahead replaces it.
		if (at === "all") selectAllText(controller.state, tr => controller.dispatch(tr))
		else if (at !== undefined) {
			const inverse = invert(controller.matrix)
			const point = inverse === undefined ? undefined : apply(inverse, at.x, at.y)

			if (point !== undefined) selectTo(point)
		}

		const type = (held: TypedAhead): void => {
			if (held.kind === "tab") {
				keymap(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", shiftKey: held.back }))

				return
			}

			if (latest.current.readOnly) return

			if (held.kind === "text") controller.dispatch(controller.state.tr.insertText(held.text).scrollIntoView(), true)
			else if (held.kind === "command") bound(held.command)
			else if (held.kind === "enter") run(held.line ? insertLineBreak : splitParagraph)
			else {
				const state = controller.state
				const selected = deleteSelectionKey(state)
				const { $from, empty } = state.selection

				if (selected !== null) controller.dispatch(selected, true)
				else if (empty && $from.parentOffset > 0) {
					// The character before the caret (both halves of a surrogate pair), as the browser's Backspace deletes it.
					const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 2), $from.parentOffset, undefined, "\ufffc")
					const lead = before.length === 2 ? before.charCodeAt(0) : 0
					const size = lead >= 0xd800 && lead <= 0xdbff ? 2 : 1

					controller.dispatch(state.tr.delete($from.pos - size, $from.pos), true)
				} else run(backspaceAtStart(defaults()), true)
			}
		}

		// What was typed while the body opened, in order, as the keys would have typed it. Focus taken elsewhere meanwhile
		// (the find field, a ribbon tab, a dialog) stays there: the editor is open, and nothing was held for it.
		const typedAhead = editing.take()

		// Its own flag too: a notes pane mounted with this body drops what the opening held, that mark with it.
		if (!typedAhead.focusMoved && !latest.current.leaveFocus) view.focus()

		// A key that leaves for another body, or waits, takes the ones after it along (`ahead` is emptied).
		const replay = (keys: readonly TypedAhead[]): void => {
			ahead = [...keys]

			for (let held = ahead.shift(); held !== undefined; held = ahead.shift()) type(held)
		}

		replay(typedAhead)
		resume.current = () => {
			if (waiting === undefined || cellToCome(latest.current.render, latest.current.shape)) return

			const held = waiting()

			waiting = undefined

			if (held) replay(editing.take())
		}

		return () => {
			redraw.current = undefined
			resume.current = undefined

			// Closed with keys still waiting; any others are another body's.
			if (waiting?.() === true) editing.drop()

			unsubscribe()

			if (aligning !== 0) frames?.cancelAnimationFrame(aligning)

			blink?.cancel()
			box.removeEventListener("mousedown", onMouseDown)
			box.removeEventListener("contextmenu", onContextMenu)
			controller.menuAt = undefined
			document.removeEventListener("mousemove", onMouseMove)
			document.removeEventListener("mouseup", onMouseUp)
			box.removeEventListener("pointerdown", onPointerDown)
			box.removeEventListener("pointermove", onPointerMove)
			box.removeEventListener("pointerup", onPointerEnd)
			box.removeEventListener("pointercancel", onPointerEnd)
			view.destroy()
			sink.replaceChildren()
		}
	}, [controller, apple, labels.editor])

	// The body's spelling: checked as it changes, its marks drawn over the painted text once the layout shows the
	// document they are positions of (marks drawn for an older one stay until then).
	const checker = spellingProp?.checker
	const spellingOptions = spellingProp?.options
	const defaultLanguage = spellingOptions?.defaultLanguage
	const ignoreUppercase = spellingOptions?.ignoreUppercase
	const ignoreWordsWithNumbers = spellingOptions?.ignoreWordsWithNumbers
	const ignoreAddresses = spellingOptions?.ignoreAddresses
	const flagRepeated = spellingOptions?.flagRepeated
	const spellingScope = spellingProp?.scope

	useEffect(() => {
		const layer = spellingRef.current

		if (controller === undefined || checker === undefined || layer === null) return

		const spelling = new TextSpelling(checker, {
			...(defaultLanguage === undefined ? {} : { defaultLanguage }),
			...(ignoreUppercase === undefined ? {} : { ignoreUppercase }),
			...(ignoreWordsWithNumbers === undefined ? {} : { ignoreWordsWithNumbers }),
			...(ignoreAddresses === undefined ? {} : { ignoreAddresses }),
			...(flagRepeated === undefined ? {} : { flagRepeated }),
			...(spellingScope === undefined ? {} : { scope: spellingScope })
		})
		const document = layer.ownerDocument
		const svg = document.createElementNS(SVG, "svg")
		const misspelt = document.createElementNS(SVG, "path")
		const repeated = document.createElementNS(SVG, "path")
		let drawn: { marks: unknown; doc: unknown; map: unknown; unit: number } = {
			marks: undefined,
			doc: undefined,
			map: undefined,
			unit: 0
		}

		svg.setAttribute("style", "position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none")
		svg.setAttribute("aria-hidden", "true")
		misspelt.setAttribute("style", "fill:none;stroke:var(--fo-spelling,#dc2626);stroke-width:1px;vector-effect:non-scaling-stroke")
		repeated.setAttribute("style", "fill:none;stroke:var(--fo-repeated,#d97706);stroke-width:1px;vector-effect:non-scaling-stroke")
		svg.append(misspelt, repeated)
		layer.replaceChildren(svg)

		const draw = (): void => {
			const marks = spelling.marks()

			if (spelling.doc !== controller.mapDoc) return

			const [a = 1, b = 0, c = 0, d = 1] = controller.matrix
			const zoom = Math.sqrt(Math.abs(a * d - b * c)) * latest.current.scale
			const unit = zoom > 0 ? 1 / zoom : 1

			if (drawn.marks === marks && drawn.doc === spelling.doc && drawn.map === controller.map && drawn.unit === unit) return

			drawn = { marks, doc: spelling.doc, map: controller.map, unit }

			const paths = spellingPaths(marks, (from, to) => controller.map.selection(from, to), unit)

			misspelt.setAttribute("d", paths.spelling)
			repeated.setAttribute("d", paths.repeated)
		}
		const sync = (): void => {
			const state = controller.state

			spelling.update(state.doc, controller.defaults, state.selection.empty ? state.selection.head : -1)
		}
		const unsubscribe = controller.subscribe(sync)
		const unlisten = spelling.subscribe(draw)

		controller.spelling = spelling
		drawSpelling.current = draw
		sync()

		return () => {
			unsubscribe()
			unlisten()
			spelling.dispose()

			if (controller.spelling === spelling) controller.spelling = undefined
			if (drawSpelling.current === draw) drawSpelling.current = undefined

			layer.replaceChildren()
		}
	}, [controller, checker, defaultLanguage, ignoreUppercase, ignoreWordsWithNumbers, ignoreAddresses, flagRepeated, spellingScope])

	useLayoutEffect(() => {
		redraw.current?.()
	}, [scale])

	useLayoutEffect(() => {
		resume.current?.()
	}, [render])

	return (
		<div
			ref={rootRef}
			className="fo-text-editor"
			style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
			data-fo-text-editor=""
		>
			<div
				ref={boxRef}
				className="fo-text-edit-box"
				style={{
					position: "absolute",
					left: 0,
					top: 0,
					transformOrigin: "0 0",
					pointerEvents: "auto",
					cursor: "text",
					touchAction: "none",
					userSelect: "none",
					WebkitUserSelect: "none"
				}}
			>
				<div
					ref={pageRef}
					style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
				/>
				<div
					ref={spellingRef}
					style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
				/>
				<div
					ref={marksRef}
					className="fo-text-marks"
					style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
				/>
			</div>
			<div
				ref={sinkRef}
				className="fo-text-sink"
				style={{
					position: "absolute",
					left: 0,
					top: 0,
					width: 640,
					height: 24,
					overflow: "hidden",
					opacity: 0,
					zIndex: -1,
					pointerEvents: "none",
					caretColor: "transparent",
					color: "transparent",
					whiteSpace: "pre-wrap"
				}}
			/>
		</div>
	)
}
