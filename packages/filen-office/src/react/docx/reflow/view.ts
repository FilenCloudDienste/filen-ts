import type { Mark, Node } from "prosemirror-model"
import { EditorState, TextSelection, type Selection as EditorSelection, type Transaction } from "prosemirror-state"
import { Mapping, StepMap } from "prosemirror-transform"
import { DecorationSet, EditorView } from "prosemirror-view"
import { DocxDocBuilder, FormatResolver, docxSchema, isWriteCommand, type DocxEditorSession } from "../../../core/docx/edit/index"
import type { Story } from "../../../core/docx/model/story"
import { blockControlAround, controlAround, controlKey, inlineControlAround, legacyFieldOf } from "../../../core/docx/forms/controls"
import { controlPress } from "../../../core/docx/forms/hits"
import { RevisionView } from "../../../core/docx/model/kinds"
import { ALL_REVISION_MARKS, commentShown, sameRevisionMarks, type RevisionMarks } from "../../../core/docx/layout/styles"
import type { OmmlRevisionView } from "../../../core/math/index"
import { docxKeyBindings, docxKeyFor, type DocxKeyBindings, type HitResult, type PagedEditor } from "../../../core/docx/paged/index"
import type { ObjectHit, ObjectHitKind } from "../../../core/docx/paged/objects"
import { selectedDrawingPositions } from "../../../core/docx/objects/group"
import { docxComments } from "../../../core/docx/review/comments"
import { referenceOf } from "../../../core/docx/stories/notes"
import { endsSection, sectionEndOf } from "../../../core/docx/stories/sections"
import type { ClientPoint, DocxEditorInteractions, DocxObjectPress } from "../DocxEditor"
import { scrollSideways } from "../scrollSideways"
import { SidewaysHold } from "../sidewaysHold"
import { clipboardMemory, type ClipboardMemory, type PastedContent, plainText } from "../edit/clipboard"
import { equationViewOf } from "../edit/equations"
import { focusView, StoryInput, textboxAttributes, viewPlugins } from "../edit/storyInput"
import { isSelectAllKey } from "../../shared/selectAllKey"
import type { DocxEditorMark } from "../edit/surface"
import {
	blockIndex,
	changedRange,
	escapesToHost,
	fillSmallGaps,
	gapRowCount,
	handFocus,
	LiveStarts,
	mergeWindows,
	ROW_WINDOW_MIN,
	releaseGapText,
	rowsAround,
	sameWindows,
	takeFocus,
	unreadSelection,
	windowAround,
	windowedState
} from "../edit/window"
import { scheduleIdle } from "@filen/shared/dom/scheduleIdle"
import type { DocxDocument } from "../store"
import { DOCX_MARK_LABELS, sameLabels, type DocxMarkLabels } from "../paint/marks"
import { DOCX_READING_LABELS, sameReadingLabels, type DocxReadingLabels } from "../edit/reading"
import { StoryCounters, markerCopy } from "../../../core/docx/reflow/counters"
import { laidTable, sameTableLook, sourceTable } from "../../../core/docx/reflow/tables"
import { CodeScan, blockPositions, composedLook, storyDecorations, type ReflowSource, type TableSource } from "./decorate"
import { LayoutFaces } from "./faces"
import { BlockHeights, estimateHeight } from "./heights"
import { drawingStories, pictureBulletWidget, reflowMarkViews, reflowNodeViews, type NestedStory, type ReflowNodeHost } from "./nodes"

// The reflowed view: the body's editing session in a visible ProseMirror view that wraps to the width of its
// scroll box, holding only the blocks on screen (and around the selection) while the others are gaps of their
// estimated or measured height, so what the DOM holds, what a keystroke costs and what opening costs do not
// grow with the document. Notes and text boxes are nested views of their own stories. Input is the browser's
// own (touch selection, IME, spellcheck off: the app's is drawn as marks); transactions go to the sessions as
// the paged editor's input sink sends them.

export interface ReflowViewOptions {
	readonly label: string
	// The id of an element describing the editing area (how to leave it from the keyboard).
	readonly describedBy?: string | undefined
	readonly readOnly: boolean
	readonly apple: boolean
	// In the desktop app: the shortcuts the browser owns are the editor's (DocxKey.desktop). Read for the default
	// keys only.
	readonly desktop?: boolean
	// The Word keys in effect (DOCX_KEYS' ids); Word's on this platform without them.
	readonly keyBindings?: DocxKeyBindings | undefined
	readonly onFind: ((replace: boolean) => void) | undefined
	// Sorted by `from`, in the body.
	readonly marks: readonly DocxEditorMark[]
	readonly interactions: DocxEditorInteractions | undefined
	readonly document: DocxDocument
	// The accessible name of a note's or text box's text shown at its reference.
	// A note's text (`mark` its mark as shown, "" for a custom one) or a text box's (`mark` "").
	readonly storyLabel?: ((kind: "footnote" | "endnote" | "textbox", mark: string) => string) | undefined
	// The words formatting marks label breaks with (English by default).
	readonly markLabels?: DocxMarkLabels | undefined
	// The words references the text shows as no text are read with (English by default).
	readonly readingLabels?: DocxReadingLabels | undefined
}

// Blocks held on each side of the selection's ends.
const SELECTION_WINDOW = 8
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "AltGraph", "Fn", "OS"])
// Rows of a long table held on each side of the selection's ends.
const ROW_MARGIN = 12
// The screens held above and below the one in view.
const OVERSCAN_SCREENS = 1
// The height taken as the view's before it is laid out.
const DEFAULT_HEIGHT = 800
const DEFAULT_WIDTH = 400
const TAP_SLOP = 10
const TAP_MS = 500

let reflowViews = 0

// A string in a stylesheet: quotes, backslashes and control characters escaped.
function cssString(value: string): string {
	let out = ""

	for (const char of value) {
		const code = char.codePointAt(0) ?? 0

		out += char === '"' || char === "\\" || code < 0x20 || code === 0x7f ? `\\${code.toString(16)} ` : char
	}

	return `"${out}"`
}

const REVISION_VIEWS: Readonly<Record<number, string>> = {
	[RevisionView.Markup]: "markup",
	[RevisionView.Final]: "final",
	[RevisionView.Original]: "original"
}

interface Target {
	readonly kind: ObjectHitKind
	readonly session: ReflowSource
	readonly getPos: () => number | undefined
	readonly mark: Mark | undefined
}

interface Press {
	readonly pointer: number
	readonly x: number
	readonly y: number
	readonly time: number
}

function pressOf(event: PointerEvent): Press {
	return { pointer: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp }
}

// Whether a touch that began as `press` ends as a tap: soon, and where it began.
function isTap(press: Press | undefined, event: PointerEvent): boolean {
	return (
		press?.pointer === event.pointerId &&
		Math.hypot(event.clientX - press.x, event.clientY - press.y) <= TAP_SLOP &&
		event.timeStamp - press.time <= TAP_MS
	)
}

// Whether a point on screen is on text `element` shows (its content's: not a list number drawn before it).
function onText(element: Element, clientX: number, clientY: number): boolean {
	const document = element.ownerDocument
	const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
	const range = document.createRange()

	for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
		if ((text.parentElement?.closest(".ProseMirror-widget") ?? null) !== null) continue

		range.selectNodeContents(text)

		for (const rect of range.getClientRects())
			if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) return true
	}

	return false
}

// The positions an edit replaced, as one step map from `before` to `after` (for decorations kept through a
// composition).
function diffMap(before: Node, after: Node): Mapping {
	const start = before.content.findDiffStart(after.content)

	if (start === null) return new Mapping()

	const end = before.content.findDiffEnd(after.content) ?? { a: before.content.size, b: after.content.size }
	const a = Math.max(start, end.a)
	const b = Math.max(start, end.b)

	return new Mapping([new StepMap([start, a - start, b - start])])
}

// One story in a view: the body (windowed) or a note's or text box's (whole).
class StoryView {
	readonly host: ReflowView
	readonly session: DocxEditorSession
	readonly story: number
	readonly view: EditorView
	readonly windowed: boolean
	windows: readonly number[] = []
	// Long tables held with some of their rows only, by top-level index, as last drawn.
	shownTables: ReadonlyMap<number, Node> = new Map()
	private selectionWindows: readonly number[] = []
	private gaps: readonly Node[] = []
	private real: EditorState
	private decorations: DecorationSet = DecorationSet.empty
	private readonly counters: StoryCounters
	private readonly codeScan = new CodeScan()
	private readonly tables: TableSource
	// Transactions, commands, input, composition and the clipboard, as the paged editor's input sink's.
	private readonly input: StoryInput
	// The caret End or typed text left (right after a character on its line), while it is the session's.
	private lineEnd: EditorSelection | undefined
	// Text typed (beforeinput insertText) the view has not read yet.
	private typing = false
	private readOnlyShown: boolean
	private rewindowed = false
	// The view exists (its state is first made while it is being made), and was taken down.
	private made = false
	private gone = false

	constructor(host: ReflowView, session: DocxEditorSession, mount: HTMLElement, windowed: boolean, label?: () => string) {
		const editor = host.editor

		this.host = host
		this.session = session
		this.story = session.story.story.index
		this.windowed = windowed
		this.real = session.state
		this.counters = new StoryCounters(editor, session)
		this.tables = windowed
			? (table, index) => {
					const entries = editor.body.edits.entries
					let entry = entries[index]

					// The pages resting, layout's view of the body takes edits only when asked (keepUp): a table blocks
					// came or went before is its own entry still, one edited in its text only looks as its previous
					// version did, else the view catches up.
					if (entry?.node !== table && editor.suspended) {
						const before = entries[index - (session.state.doc.childCount - entries.length)] ?? entry

						if (before !== undefined && (before.node === table || sameTableLook(before.node, table)))
							return laidTable(editor.edits.model, before.laid[0], editor.edits.rows)

						editor.keepUp()
						entry = editor.body.edits.entries[index]
					}

					return entry?.node === table
						? laidTable(editor.edits.model, entry.laid[0], editor.edits.rows)
						: sourceTable(session.story.part, table)
				}
			: table => sourceTable(session.story.part, table)
		this.input = new StoryInput({
			editor,
			clipboard: host.clipboard,
			session: () => session,
			view: () => this.view,
			readOnly: () => this.readOnly,
			sync: force => this.sync(force),
			readSelection: () => this.readSelection(),
			beforeDispatch: tr => this.beforeDispatch(tr),
			afterDispatch: (tr, fromView) => {
				if (this.typing && fromView && tr.docChanged) this.typed()
			},
			afterTyping: () => {
				// Typed text leaves the caret right after a character on its line (see lineEnd).
				if (this.typing) this.typed()
			},
			// What waited for the composition to end (blocks scrolled into view) is done now.
			afterComposition: () => queueMicrotask(() => this.host.afterComposition(this)),
			escape: () => {
				// Out of a note or text box, back to the body at its reference.
				if (this.windowed) return false

				host.leave(this)

				return true
			}
		})
		this.readOnlyShown = this.readOnly
		host.register(this, mount)

		const nodeHost: ReflowNodeHost = host

		this.view = new EditorView(mount, {
			state: this.viewState(session.state),
			editable: () => !this.readOnly,
			dispatchTransaction: tr => this.input.dispatch(tr),
			plugins: viewPlugins(session.state),
			nodeViews: reflowNodeViews(nodeHost, session),
			markViews: reflowMarkViews(nodeHost, session),
			decorations: () => this.decorations,
			...this.input.clipboardProps(() => {
				const state = this.session.state
				const { from, to } = state.selection

				return plainText(state.doc, from, to, this.markerTexts(from, to), host.editor.view)
			}),
			// The view scrolls to the caret itself (ReflowView.scrollToCaret): never ProseMirror's own.
			handleScrollToSelection: () => true,
			handleKeyDown: (_view, event) => this.keyDown(event),
			handleDOMEvents: {
				keydown: (view, event) => {
					this.input.keyEvent(event)

					// An Escape the editor does not take, in the body's view, is the host's (see escapesToHost).
					if (windowed && escapesToHost(editor, event)) return true
					// Read-only, the view is not editable and ProseMirror's own key handling is off: Select All, the
					// app's find and the shortcuts that change nothing.
					if (view.editable || view.composing || event.isComposing) return false

					const mod = host.apple ? event.metaKey : event.ctrlKey

					if (!(mod && isSelectAllKey(event) ? this.input.selectAll() : this.shortcutKey(event, true))) return false

					event.preventDefault()

					return true
				},
				keyup: (_view, event) => {
					this.input.keyEvent(event)

					return false
				},
				focus: () => {
					host.focused(this)

					return false
				},
				beforeinput: (view, event) => {
					if (event.inputType === "insertText") this.typing = true

					return this.input.beforeInput(view, event)
				},
				copy: (_view, event) => this.input.copyEvent(event, false),
				cut: (_view, event) => this.input.copyEvent(event, true),
				compositionstart: view => {
					this.input.compositionStarted(view)

					return false
				},
				compositionupdate: (_view, event) => {
					this.input.compositionUpdated(event)

					return false
				},
				compositionend: (view, event) => {
					this.input.compositionEnded(view, event)

					return false
				}
			},
			attributes: () => ({
				...textboxAttributes(label?.() ?? host.label, host.describedBy, this.readOnly),
				class: windowed ? "fo-docx-reflow-doc" : "fo-docx-reflow-doc fo-docx-reflow-nested"
			})
		})
		// After ProseMirror's own dragstart (which writes the raw selection): a drag out writes what the revision
		// view shows, as a copy does. A move inside the editor takes view.dragging's slice, left whole.
		this.view.dom.addEventListener("dragstart", this.dragStart)
		this.made = true
	}

	private readonly dragStart = (event: DragEvent): void => {
		const data = event.dataTransfer

		if (data === null || this.view.dragging === null || this.host.editor.view === RevisionView.Markup) return

		const content = this.input.serialized()

		if (content === undefined) return

		data.setData("text/html", content.html)
		data.setData("text/plain", content.text)
	}

	private get viewComposing(): boolean {
		return this.made && this.view.composing
	}

	get readOnly(): boolean {
		return this.host.readOnlyOption || this.session.readOnly
	}

	destroy(): void {
		this.gone = true
		this.host.unregister(this)
		this.view.dom.removeEventListener("dragstart", this.dragStart)
		this.view.destroy()
	}

	// The view's editability and attributes follow read-only.
	refreshReadOnly(): void {
		const readOnly = this.readOnly

		if (readOnly === this.readOnlyShown) return

		this.readOnlyShown = readOnly
		this.view.setProps({})
	}

	// Brings the view to the session's state; `force`: also when that did not change (the view's DOM may differ
	// from its state after a refused change).
	sync(force = false): void {
		const real = this.session.state

		if (real === this.real && !force) return

		if (real.doc !== this.real.doc) this.host.changed(this, this.real.doc, real.doc)

		const state = real === this.real ? this.view.state : this.viewState(real)

		this.real = real
		this.view.updateState(state)
		this.host.rendered(this)
	}

	// Brings the view to a session state made elsewhere (a command, another story's view), a caret move the
	// browser made that the view has not read yet taken into the session first (unreadSelection).
	follow(): void {
		this.readSelection()
		this.sync()
	}

	private readSelection(): void {
		// The view's positions are the session's only while its document is the one the view shows.
		if (this.session.state.doc !== this.real.doc) return

		const tr = unreadSelection(this.view)

		if (tr !== undefined) this.input.dispatch(tr)
	}

	// Fields may show their codes or results otherwise (the editor's view of them changed).
	recode(): void {
		this.codeScan.reset()
		this.counters.invalidate(-1)
		this.redraw()
	}

	// Takes the blocks in view anew (scrolling) or draws decorations anew (marks, look): never while composing.
	redraw(): void {
		if (this.gone) return

		if (this.view.composing) {
			this.rewindowed = true

			return
		}

		this.readSelection()
		this.view.updateState(this.viewState(this.real))
		this.host.rendered(this)
	}

	afterComposition(): void {
		if (!this.rewindowed) return

		this.rewindowed = false
		this.redraw()
	}

	// The view's state for the session's `real`: the blocks held (windowed) and its decorations.
	private viewState(real: EditorState): EditorState {
		const doc = real.doc
		const host = this.host
		let state: EditorState
		let windows: readonly number[] | undefined

		if (this.windowed) {
			const story = host.starts
			const { from, to } = real.selection
			const a = blockIndex(doc, story, from)
			const b = Math.max(a, blockIndex(doc, story, to))

			this.selectionWindows = windowAround(this.selectionWindows, a, b, doc.childCount, SELECTION_WINDOW)

			// Composing, the blocks stay what they were (the text being composed must not be drawn again).
			const merged = !this.viewComposing
				? fillSmallGaps(doc, mergeWindows(this.selectionWindows, host.viewportWindow(doc)))
				: this.windows

			windows = sameWindows(merged, this.windows) ? this.windows : merged
			this.windows = windows

			const reference = host.pinned()
			const pinned = reference === undefined ? [] : [reference]
			const windowed = windowedState(real, windows, story, this.gaps, (index, table, pos) =>
				mergeWindows(rowsAround(table, pos, [from, to, ...pinned], ROW_MARGIN), host.screenRows(index))
			)

			this.gaps = windowed.gaps
			this.shownTables = windowed.tables
			state = windowed.state
		} else {
			state = windowedState(real, [0, doc.childCount], undefined, []).state
		}

		this.decorations = this.viewComposing
			? this.composed(this.decorations.map(diffMap(this.view.state.doc, state.doc), state.doc), state)
			: storyDecorations({
					session: this.session,
					doc: real.doc,
					shown: state.doc,
					windows,
					starts: this.windowed ? host.starts : undefined,
					counters: this.counters,
					faces: host.faces,
					facesVersion: host.facesVersion,
					view: host.editor.view,
					marks: this.windowed ? host.marks : [],
					tables: this.tables,
					codeShown: field => host.editor.fieldCodeShown(field),
					codeScan: this.windowed ? this.codeScan : undefined,
					shownTables: this.shownTables,
					formattingMarks: host.formattingMarks,
					pictureBullet: (bullet, width, height) => pictureBulletWidget(host, bullet, width, height)
				})

		return state
	}

	private composed(decorations: DecorationSet, { doc, selection }: EditorState): DecorationSet {
		const look = composedLook(this.session, decorations, doc, selection.head)

		if (look === undefined) return decorations

		// The runs draw it again once the composition ends.
		this.rewindowed = true

		return decorations.add(doc, [look])
	}

	// The list markers of the paragraphs in [from, to) as a copy writes them before their text (the paged
	// layout, resting, has none to give).
	private markerTexts(from: number, to: number): (pos: number) => string {
		const doc = this.session.state.doc
		const starts = this.windowed ? this.host.starts : undefined
		const texts = new Map<number, string>()

		this.counters.count(
			this.session,
			doc,
			blockIndex(doc, starts, from),
			blockIndex(doc, starts, to) + 1,
			blockPositions(doc, starts),
			(pos, text, paragraph, suffix) => texts.set(pos, markerCopy(this.session, paragraph, text, suffix)),
			() => undefined,
			(start, end) => start < to && end > from
		)

		return pos => texts.get(pos) ?? ""
	}

	invalidateCounters(index: number): void {
		this.counters.invalidate(index)
		this.codeScan.invalidate(index)
	}

	// Before the session takes a transaction of this view's.
	private beforeDispatch(tr: Transaction): void {
		// Typed in this view (it has focus): editing is in its story. A change the view read from its DOM while
		// another story's view has focus (a node view drawn anew) moves nothing.
		if (this.view.hasFocus()) this.host.enter(this)

		// The top-level blocks the change touches, found from its steps (what the body's heights and counters
		// redo), before the session's document moves on.
		if (this.windowed && tr.docChanged) {
			const changed = changedRange(tr)
			const story = this.host.starts
			const doc = tr.before

			this.host.hint(
				doc,
				changed === undefined ? undefined : [blockIndex(doc, story, changed.from), blockIndex(doc, story, changed.to)]
			)
		}
	}

	// Typed text was applied: the caret it leaves is right after a character on its line (see lineEnd).
	private typed(): void {
		const selection = this.session.state.selection

		this.typing = false
		this.lineEnd = selection.empty ? selection : undefined
	}

	// The session is taking a transaction of this view's.
	get applying(): boolean {
		return this.input.applying
	}

	// The selection as a copy writes it, or undefined when it is empty.
	clipboardContent(): { readonly html: string; readonly text: string } | undefined {
		return this.input.clipboardContent()
	}

	deleteSelection(): boolean {
		return this.input.deleteSelection()
	}

	paste(content: PastedContent): boolean {
		return this.input.paste(content)
	}

	selectAll(): boolean {
		return this.input.selectAll()
	}

	// Whether a line wraps at `pos` (it ends one line and starts the next).
	private wrapsAt(pos: number): boolean {
		if (this.session.state.doc !== this.real.doc) return false

		try {
			return Math.abs(this.view.coordsAtPos(pos, -1).top - this.view.coordsAtPos(pos, 1).top) > 1
		} catch {
			return false
		}
	}

	// Keys the view handles itself; caret motion is the browser's (the text is where it is drawn).
	private keyDown(event: KeyboardEvent): boolean {
		// A modifier pressed alone (Shift before Shift+Home) changes nothing.
		if (this.view.composing || event.isComposing || MODIFIER_KEYS.has(event.key)) return false

		const lineEnd = this.lineEnd

		this.lineEnd = undefined
		this.typing = false

		const host = this.host
		const editor = host.editor
		const apple = host.apple
		const mod = apple ? event.metaKey : event.ctrlKey
		const extend = event.shiftKey
		const readOnly = this.readOnly

		host.enter(this)

		const state = this.session.state

		switch (event.key) {
			case "Home":
			case "End": {
				// The document's start or end: the view holds it once the caret is there.
				if (mod) return this.windowed && editor.moveDocumentBoundary(event.key === "End" ? 1 : -1, extend)
				if (event.altKey || event.ctrlKey || event.metaKey) return false

				// The line's start or end, as on the pages (Safari on a Mac only scrolls).
				const selection = this.view.dom.ownerDocument.getSelection()

				if (selection === null || typeof selection.modify !== "function") return false

				const alter = extend ? "extend" : "move"
				const end = event.key === "End"
				const from = state.selection.head

				// The end of a line that wraps is where the next line starts, and the browser takes a caret End or
				// typing put there for the next line's (ProseMirror redraws the selection without the side it was
				// on): from there both keys step back over the character before it first, as Word's stay on the
				// line the caret ends.
				const upstream = state.selection === lineEnd && (extend || state.selection.empty) && this.wrapsAt(from)

				if (upstream) selection.modify(alter, "backward", "character")

				selection.modify(alter, end ? "forward" : "backward", "lineboundary")
				this.readSelection()

				const after = this.session.state.selection

				if (end && (after.head > from || upstream)) this.lineEnd = after

				return true
			}
		}

		return this.input.editingKey(event, apple, readOnly, this.windowed) ?? this.shortcutKey(event, readOnly)
	}

	// The app's find (Go To too: no pages here), Repeat and the editor commands' keys; read-only only what changes
	// nothing (the view: Alt+F9), as the host runs it. The host's own keys go on to the host.
	private shortcutKey(event: KeyboardEvent, readOnly: boolean): boolean {
		const host = this.host
		const editor = host.editor
		const run = docxKeyFor(event, host.keyBindings, host.apple)

		if (run === undefined || run.kind === "host") return false

		if (run.kind === "app") {
			if (run.key === "repeat") return !readOnly && editor.repeat()

			host.find(run.key === "replace")

			return host.canFind
		}

		if (readOnly && isWriteCommand(run.command.type)) return false

		host.enter(this)
		void editor.execute(run.command)

		return true
	}

	// The position under a point on screen in this story.
	positionAt(clientX: number, clientY: number): number | undefined {
		return this.view.posAtCoords({ left: clientX, top: clientY })?.pos
	}

	focus(): void {
		focusView(this.view)
	}
}

// A note or text box shown, not edited: its story's document built for showing (no editing session is made for
// a note scrolled past), drawn as the editable views draw it, until it is made editable (ReflowView.nest).
class ShownStory {
	readonly view: EditorView
	private readonly host: ReflowView
	private readonly source: ReflowSource
	private readonly counters: StoryCounters
	private decorations: DecorationSet

	constructor(host: ReflowView, story: Story, mount: HTMLElement) {
		const context = host.editor.body.session.context
		const built = new DocxDocBuilder(context, "eager").build(story)

		this.host = host
		this.source = {
			formats: new FormatResolver(context, built.part),
			context,
			story: built,
			state: EditorState.create({ doc: built.doc })
		}
		this.counters = new StoryCounters(host.editor, this.source)
		this.decorations = this.decorate()
		host.register(this)
		this.view = new EditorView(mount, {
			state: this.source.state,
			editable: () => false,
			nodeViews: reflowNodeViews(host, this.source),
			markViews: reflowMarkViews(host, this.source),
			decorations: () => this.decorations,
			attributes: { class: "fo-docx-reflow-doc fo-docx-reflow-nested", translate: "no" }
		})
	}

	private decorate(): DecorationSet {
		const host = this.host
		const part = this.source.story.part

		return storyDecorations({
			session: this.source,
			doc: this.source.state.doc,
			windows: undefined,
			starts: undefined,
			counters: this.counters,
			faces: host.faces,
			facesVersion: host.facesVersion,
			view: host.editor.view,
			marks: [],
			tables: table => sourceTable(part, table),
			codeShown: field => host.editor.fieldCodeShown(field),
			codeScan: undefined,
			formattingMarks: host.formattingMarks,
			pictureBullet: (bullet, width, height) => pictureBulletWidget(host, bullet, width, height)
		})
	}

	redraw(): void {
		this.counters.invalidate(-1)
		this.decorations = this.decorate()
		this.view.updateState(this.view.state)
	}

	destroy(): void {
		this.host.unregister(this)
		this.view.destroy()
	}
}

export class ReflowView implements ReflowNodeHost {
	readonly editor: PagedEditor
	readonly scroller: HTMLElement
	readonly heights = new BlockHeights()
	readonly clipboard: ClipboardMemory
	readonly main: StoryView
	private options: ReflowViewOptions
	private readonly layoutFaces: LayoutFaces
	private readonly content: HTMLElement
	private readonly stories = new Map<HTMLElement, StoryView>()
	private readonly targets = new WeakMap<Element, Target>()
	// The elements nested stories are in, edited or only shown.
	private readonly mounts = new WeakSet<Element>()
	// Where each nested story's reference is in the body (the story being edited keeps its block held), how each
	// is made editable, the stories only shown, and the reference of a story entered while not shown.
	private readonly pins = new Map<number, () => number | undefined>()
	private readonly editors = new Map<number, () => StoryView | undefined>()
	private readonly shown = new Set<ShownStory>()
	private readonly refreshers = new Set<() => void>()
	private entered: { readonly story: number; readonly pos: number } | undefined
	// The blocks the keystroke being applied touches (see hint).
	private edited: { readonly doc: Node; readonly blocks: readonly [number, number] } | undefined
	// The blocks held for the screen ([from, to)), the gaps' boxes and the blocks' elements as last drawn.
	private viewport: readonly number[] = []
	// Of long tables on screen (by top-level index), the rows held for it ([from, to)); rows' measured heights; the
	// rows drawn, by element.
	private tableRows = new Map<number, readonly number[]>()
	private readonly rowHeights = new WeakMap<Node, number>()
	private rows = new Map<Element, Node>()
	private gapBoxes: { readonly element: HTMLElement; readonly from: number; readonly to: number }[] = []
	private blocks = new Map<Element, number>()
	private readonly blockObserver: ResizeObserver | undefined
	private readonly boxObserver: ResizeObserver | undefined
	private width = 0
	private frame = 0
	private work = { viewport: false, caret: false }
	private press: Press | undefined
	private readonly sideways = new SidewaysHold()
	private handleFixed: { readonly end: "start" | "end"; readonly fixed: number } | undefined
	private readonly stopListening: () => void
	private readonly cleanups: (() => void)[] = []
	// Where the body's top-level blocks start, kept up edit by edit (layout's view of it is behind while the
	// pages rest).
	readonly starts: LiveStarts
	private warmed = false
	// The changes Show Markup leaves unmarked, as the stylesheet below has them.
	private marksShown: RevisionMarks = ALL_REVISION_MARKS
	private marksSheet: HTMLStyleElement | undefined
	// Comments Show Markup hides (undefined: every one): a press on their text is no comment's.
	private hiddenComments: ReadonlySet<string> | undefined = new Set()
	private readonly id = ++reflowViews
	private destroyed = false

	constructor(editor: PagedEditor, scroller: HTMLElement, options: ReflowViewOptions) {
		this.editor = editor
		this.scroller = scroller
		this.options = options
		this.clipboard = clipboardMemory(editor)
		this.layoutFaces = new LayoutFaces(editor)
		this.layoutFaces.refresh()
		this.width = scroller.clientWidth > 0 ? scroller.clientWidth : DEFAULT_WIDTH

		// Headers and footers (and text boxes in them) are not shown here: editing goes back to the body, and their
		// commands are off.
		const active = this.holder(editor.activeStory)?.kind

		if (active === "header" || active === "footer") editor.exitStory()

		editor.setHeadersShown(false)

		const doc = editor.body.session.state.doc
		const starts = new LiveStarts(doc)

		this.starts = starts
		this.cleanups.push(editor.body.session.onApplied(transactions => starts.applyAll(transactions)))
		this.heights.reset(doc, this.width)

		// The caret's block on screen a third of the way down.
		const caret = blockIndex(doc, starts, editor.body.session.state.selection.head)
		const top = Math.max(0, this.heights.top(caret) - this.screen() / 3)

		this.viewport = this.viewportAt(top)
		this.tableRows = this.rowsOnScreen(
			doc,
			this.viewport[0] ?? 0,
			(this.viewport[1] ?? 0) - 1,
			top - this.screen(),
			top + 2 * this.screen()
		)
		this.content = document.createElement("div")
		this.content.className = "fo-docx-reflow-content"
		scroller.appendChild(this.content)
		this.blockObserver = typeof ResizeObserver === "function" ? new ResizeObserver(entries => this.measured(entries)) : undefined
		this.boxObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => this.resized()) : undefined
		this.boxObserver?.observe(scroller)
		this.main = new StoryView(this, editor.body.session, this.content, true)
		this.rendered(this.main)
		this.showRevisions()
		this.showMarks()
		// A thread added or gone while reviewers' comments are hidden: its text's highlight follows.
		this.cleanups.push(
			docxComments(editor).subscribe(() => {
				if (this.marksShown.comments !== false && this.marksShown.hiddenAuthors.size > 0) this.showUnmarked()
			})
		)
		scroller.scrollTop = top + this.origin()

		const listen = <K extends keyof HTMLElementEventMap>(
			type: K,
			listener: (event: HTMLElementEventMap[K]) => void,
			capture = false
		): void => {
			scroller.addEventListener(type, listener, { capture, passive: type === "scroll" })
			this.cleanups.push(() => scroller.removeEventListener(type, listener, { capture }))
		}

		listen("scroll", () => this.request({ viewport: true }))
		listen("pointerdown", event => this.pointerDown(event), true)
		listen("pointerup", event => this.pointerUp(event), true)
		listen("pointercancel", () => {
			this.press = undefined
		})
		listen("focusin", () => {
			scroller.dataset["foFocused"] = ""
		})
		listen("focusout", event => {
			if (!(event.relatedTarget instanceof globalThis.Node && scroller.contains(event.relatedTarget)))
				delete scroller.dataset["foFocused"]
		})

		this.stopListening = editor.subscribe(event => {
			if (event.type === "pages") {
				// The faces fonts draw with: every paragraph's look and run decorations anew (in place).
				if (this.layoutFaces.refresh()) this.refresh()

				return
			}

			if (event.type === "document") {
				// Another revision view: equations are painted anew for it (their trees differ per view) and tables'
				// banding counts the rows it shows, in place.
				if (this.showRevisions()) this.refresh()

				// Formatting marks shown or hidden: the stories only shown drawn anew (the others are below).
				if (this.showMarks()) for (const shown of [...this.shown]) shown.redraw()

				// The view of field codes may have changed: decorations drawn anew.
				for (const story of [...this.stories.values()]) {
					story.refreshReadOnly()
					story.recode()
				}
			}

			for (const story of this.stories.values()) if (!story.applying) story.follow()

			if (event.type === "story") this.storyEntered()

			// What the view shows changed, not the caret (an edit reports a selection too): the text stays where it is.
			if (event.type !== "document") this.request({ caret: true })
		})

		this.request({ caret: true })
		this.warmUp()

		// Shown in place of a view that had focus: typing goes on here.
		if (takeFocus(editor)) this.focus()
	}

	// ---- what the nodes and stories ask -------------------------------------------------------------------------

	get document(): DocxDocument {
		return this.options.document
	}

	get faces(): (family: string) => string | undefined {
		return this.layoutFaces.faces
	}

	get facesVersion(): number {
		return this.layoutFaces.version
	}

	get label(): string {
		return this.options.label
	}

	get describedBy(): string | undefined {
		return this.options.describedBy
	}

	get apple(): boolean {
		return this.options.apple
	}

	get keyBindings(): DocxKeyBindings {
		return this.options.keyBindings ?? docxKeyBindings(this.options.apple, this.options.desktop === true)
	}

	get readOnlyOption(): boolean {
		return this.options.readOnly
	}

	get marks(): readonly DocxEditorMark[] {
		return this.options.marks
	}

	// The accessible name of a note's (its mark as shown: "3", "" for none) or text box's text (the document's
	// name when the app gives none).
	storyLabel(kind: string, mark: string): string {
		return this.options.storyLabel?.(kind === "footnote" || kind === "endnote" ? kind : "textbox", mark) ?? this.options.label
	}

	get canFind(): boolean {
		return this.options.onFind !== undefined
	}

	find(replace: boolean): void {
		this.options.onFind?.(replace)
	}

	unregister(story: StoryView | ShownStory): void {
		if (story instanceof ShownStory) {
			this.shown.delete(story)

			return
		}

		for (const [mount, other] of this.stories) if (other === story) this.stories.delete(mount)
	}

	// Shows story `story` in `mount`: editable when it has a session (it was edited or is being edited), else
	// only shown (no session is made for a note scrolled past) until a press, focus or the editor going there
	// makes it editable.
	nest(story: number, mount: HTMLElement, at: () => number | undefined, mark: () => string = () => ""): NestedStory {
		const editor = this.editor
		const target = editor.edits.model.stories[story]

		if (target === undefined || this.destroyed) return { release: () => undefined, relabel: () => undefined }

		let editable: StoryView | undefined
		let shown: ShownStory | undefined
		const kind = target.kind
		const label = (): string => this.storyLabel(kind, mark())
		const edit = (): StoryView | undefined => {
			if (editable !== undefined || this.destroyed) return editable

			const session = editor.storySession(story)

			if (session === undefined) return undefined

			shown?.destroy()
			shown = undefined
			mount.removeAttribute("tabindex")
			editable = new StoryView(this, session, mount, false, label)

			return editable
		}
		let press: Press | undefined
		const enter = (event: PointerEvent): void => {
			const view = edit()

			if (view === undefined) return

			// The press lands where it was made, now in the editable story.
			const pos = view.positionAt(event.clientX, event.clientY)

			event.preventDefault()
			view.focus()

			if (pos !== undefined) view.view.dispatch(view.view.state.tr.setSelection(TextSelection.near(view.view.state.doc.resolve(pos))))
		}
		const pointer = (event: PointerEvent): void => {
			if (editable !== undefined || event.button !== 0) return

			// A touch may scroll the page: it enters the story once it ends as a tap.
			if (event.pointerType === "touch") press = pressOf(event)
			else enter(event)
		}
		const pointerUp = (event: PointerEvent): void => {
			const began = press

			press = undefined

			// Not a tap the app took for an object in the story (pressObject).
			if (editable === undefined && !event.defaultPrevented && isTap(began, event)) enter(event)
		}
		const pointerCancel = (): void => {
			press = undefined
		}
		const focus = (): void => {
			if (editable === undefined) edit()?.focus()
		}

		mount.setAttribute("aria-label", label())

		if (editor.sessions.some(session => session.story.story.index === story)) edit()
		else {
			shown = new ShownStory(this, target, mount)
			// Reachable from the keyboard: focusing it makes it editable.
			mount.tabIndex = 0
		}

		mount.addEventListener("pointerdown", pointer, true)
		mount.addEventListener("pointerup", pointerUp, true)
		mount.addEventListener("pointercancel", pointerCancel, true)
		mount.addEventListener("focusin", focus)
		this.mounts.add(mount)
		this.pins.set(story, at)
		this.editors.set(story, edit)

		const relabel = (): void => {
			// An editable story's name is its view's attribute (drawn again with it).
			if (editable !== undefined) editable.view.setProps({})
			else mount.setAttribute("aria-label", label())
		}
		const release = (): void => {
			const focused = editable?.view.hasFocus() === true

			mount.removeEventListener("pointerdown", pointer, true)
			mount.removeEventListener("pointerup", pointerUp, true)
			mount.removeEventListener("pointercancel", pointerCancel, true)
			mount.removeEventListener("focusin", focus)
			shown?.destroy()
			editable?.destroy()

			if (this.pins.get(story) === at) this.pins.delete(story)
			if (this.editors.get(story) === edit) this.editors.delete(story)
			if (this.destroyed) return

			// A node view made anew (its paragraph drawn again) shows the story again at once: editing stays in it
			// (focus too). Only when its reference went does editing go back to the body.
			queueMicrotask(() => {
				if (this.destroyed) return

				const again = this.editors.get(story)

				if (again !== undefined) {
					if (focused) again()?.focus()
				} else if (this.editor.activeStory === story) {
					this.editor.exitStory()
				}
			})
		}

		return { release, relabel }
	}

	// Editing went to another story: a note or text box shown is made editable and takes focus (from the
	// keyboard, note.goto, review.next); one not shown has its reference block held, then made so. A header or
	// footer, or a text box in one, is left at once.
	private storyEntered(): void {
		const editor = this.editor
		const active = editor.activeStory

		if (active === editor.body.session.story.story.index) return

		const holder = this.holder(active)
		const kind = holder?.kind

		// Mobile view shows no headers or footers (as Word's): editing does not go to one (once the editor's
		// story change is done).
		if (kind === "header" || kind === "footer") {
			queueMicrotask(() => {
				if (!this.destroyed && editor.activeStory === active) editor.exitStory()
			})

			return
		}

		const edit = this.editors.get(active)

		if (edit !== undefined) {
			const view = edit()

			if (view !== undefined && !view.view.hasFocus() && this.hadFocus()) view.focus()

			return
		}

		// Its reference off the screen: found once (the story was entered), held, and shown.
		const pos = holder === undefined ? -1 : this.referencePos(holder)

		if (pos < 0) return

		this.entered = { story: active, pos }
		this.main.redraw()

		const view = this.editors.get(active)?.()

		if (view !== undefined && this.hadFocus()) view.focus()
	}

	// The story the body refers to that holds story `story`: itself, or for a text box in another story (a note, a
	// header, another text box) the outermost one.
	private holder(story: number): Story | undefined {
		const stories = this.editor.edits.model.stories
		const body = this.editor.body.session.story.story.index
		let holder = stories[story]

		while (holder?.kind === "textbox" && holder.parent !== body) holder = stories[holder.parent]

		return holder
	}

	// Where in the body the reference of a note, or the drawing showing a text box, is; -1 for none.
	private referencePos(holder: Story): number {
		const session = this.editor.body.session
		const doc = session.state.doc

		if (holder.kind === "footnote" || holder.kind === "endnote")
			return holder.id === undefined ? -1 : referenceOf(doc, holder.kind, holder.id)

		let found = -1

		doc.descendants((node, pos) => {
			if (found < 0 && node.type.name === "drawing" && drawingStories(this.editor, session, node)?.includes(holder.index) === true)
				found = pos

			return found < 0 && !node.isInline
		})

		return found
	}

	private hadFocus(): boolean {
		const active = this.scroller.ownerDocument.activeElement

		return active !== null && this.scroller.contains(active)
	}

	// Called again when the faces fonts draw with or the revision view change (a paragraph's look, an equation).
	live(refresh: () => void): () => void {
		this.refreshers.add(refresh)

		return () => {
			this.refreshers.delete(refresh)
		}
	}

	private refresh(): void {
		for (const refresh of [...this.refreshers]) refresh()
		for (const story of [...this.stories.values()]) story.redraw()
		for (const shown of [...this.shown]) shown.redraw()
	}

	register(story: ShownStory): void
	register(story: StoryView, mount: HTMLElement): void
	register(story: StoryView | ShownStory, mount?: HTMLElement): void {
		if (story instanceof ShownStory) {
			this.shown.add(story)

			return
		}

		if (mount === undefined) return

		mount.classList.add("fo-docx-reflow-story")
		this.stories.set(mount, story)
	}

	target(element: HTMLElement, kind: ObjectHitKind, session: ReflowSource, getPos: () => number | undefined, mark?: Mark): void {
		this.targets.set(element, { kind, session, getPos, mark })
	}

	// Editing moves to the story of the view that took focus or input.
	focused(story: StoryView): void {
		this.enter(story)
	}

	enter(story: StoryView): void {
		const editor = this.editor

		if (editor.activeStory === story.story) return

		if (story === this.main) editor.exitStory()
		else editor.enterStory(story.story, -1)
	}

	// Escape from a note or text box: back to the body, its caret where it was (as on the pages).
	leave(story: StoryView): void {
		this.enter(story)
		this.editor.exitStory()
		this.main.focus()
		this.request({ caret: true })
	}

	afterComposition(story: StoryView): void {
		story.afterComposition()
	}

	// ---- the body's blocks, their heights and the screen --------------------------------------------------------

	// The view's height, or what it is taken to be before it is laid out.
	private screen(): number {
		return this.scroller.clientHeight > 0 ? this.scroller.clientHeight : DEFAULT_HEIGHT
	}

	// Where the body's blocks start in the scroll box.
	private origin(): number {
		return this.content.offsetTop
	}

	// The blocks to hold for a screen whose top is `top` (in the blocks' coordinates), a screen more each way.
	private viewportAt(top: number): readonly number[] {
		const screen = this.screen()
		const over = screen * OVERSCAN_SCREENS
		const count = this.heights.count

		return count === 0 ? [] : [this.heights.indexAt(top - over), Math.min(count, this.heights.indexAt(top + screen + over) + 1)]
	}

	// The rows of long table `index` on screen (a screen more each way).
	screenRows(index: number): readonly number[] {
		return this.tableRows.get(index) ?? []
	}

	private rowHeight(row: Node): number {
		return this.rowHeights.get(row) ?? estimateHeight(row, this.width)
	}

	// The rows of the long tables among blocks [first, last] that are within [top, bottom) (the blocks' offsets).
	private rowsOnScreen(doc: Node, first: number, last: number, top: number, bottom: number): Map<number, readonly number[]> {
		const out = new Map<number, readonly number[]>()

		for (let index = first; index <= last && index < doc.childCount; index++) {
			const table = doc.child(index)

			if (table.type.name !== "table" || table.childCount <= ROW_WINDOW_MIN) continue

			let y = this.heights.top(index)
			let from = -1
			let to = table.childCount

			for (let row = 0; row < table.childCount; row++) {
				const height = this.rowHeight(table.child(row))

				if (from < 0 && y + height > top) from = row

				y += height

				if (y >= bottom) {
					to = row + 1

					break
				}
			}

			if (from >= 0) out.set(index, [from, Math.max(from + 1, to)])
		}

		return out
	}

	// The blocks held for the screen, and the one holding the reference of a note or text box being edited.
	viewportWindow(doc: Node): readonly number[] {
		const [from = 0, to = 0] = this.viewport
		const count = doc.childCount
		const screen = [Math.min(from, count), Math.min(to, count)]
		const pinned = this.pinned()

		if (pinned === undefined) return screen

		const index = blockIndex(doc, this.starts, pinned)

		return mergeWindows(screen, [index, index + 1])
	}

	// Where in the body the reference of the note or text box being edited is (its block, and its row of a long
	// table, stay held), or undefined while the body is edited.
	pinned(): number | undefined {
		const active = this.editor.activeStory

		if (active === this.editor.body.session.story.story.index) return undefined

		// A text box in a note: the note's reference (its own is in the note).
		return this.pins.get(this.holder(active)?.index ?? active)?.() ?? (this.entered?.story === active ? this.entered.pos : undefined)
	}

	// A keystroke in the body about to change `doc`'s blocks [from, to] (indices).
	hint(doc: Node, blocks: readonly [number, number] | undefined): void {
		this.edited = blocks === undefined ? undefined : { doc, blocks }
	}

	// The body changed from `before` to `after`: the blocks it replaced are estimated anew (keeping what was
	// measured of a block edited in place) and counted again.
	changed(story: StoryView, before: Node, after: Node): void {
		if (story !== this.main) return

		const oldCount = before.childCount
		const newCount = after.childCount
		const delta = newCount - oldCount
		const hint = this.edited?.doc === before ? this.edited.blocks : undefined
		let start = 0
		let oldEnd = oldCount
		let newEnd = newCount

		this.edited = undefined

		// A keystroke: the blocks its step touched, when those beside them are the ones they were (else, a
		// command's change: the blocks compared from both ends).
		if (
			hint !== undefined &&
			(hint[0] === 0 || before.child(hint[0] - 1) === after.child(hint[0] - 1)) &&
			(hint[1] + 1 >= oldCount ? hint[1] + 1 + delta === newCount : before.child(hint[1] + 1) === after.child(hint[1] + 1 + delta))
		) {
			start = hint[0]
			oldEnd = hint[1] + 1
			newEnd = oldEnd + delta
		} else {
			while (start < oldCount && start < newCount && before.child(start) === after.child(start)) start++

			while (oldEnd > start && newEnd > start && before.child(oldEnd - 1) === after.child(newEnd - 1)) {
				oldEnd--
				newEnd--
			}
		}

		const inserted: Node[] = []

		for (let k = start; k < newEnd; k++) inserted.push(after.child(k))

		this.heights.splice(start, oldEnd - start, inserted, this.width)

		// The document's own properties (its final section's) or a section's end changed: notes are numbered
		// again from the start (a section's note properties apply from its start).
		const part = this.editor.body.session.story.part
		const ends = (block: Node | undefined): string =>
			block === undefined || !endsSection(part, block)
				? ""
				: `${String(block.attrs["sectPr"])}:${JSON.stringify(sectionEndOf(block).edit ?? null)}`
		let sections = before.attrs !== after.attrs

		if (!sections && oldEnd - start === inserted.length) {
			// Edited in place: a section end whose properties changed.
			for (let k = 0; !sections && k < inserted.length; k++) sections = ends(inserted[k]) !== ends(before.child(start + k))
		} else if (!sections) {
			// Blocks came or went: a section end among them.
			for (let k = start; !sections && k < oldEnd; k++) sections = ends(before.child(k)) !== ""
			for (let k = 0; !sections && k < inserted.length; k++) sections = ends(inserted[k]) !== ""
		}

		story.invalidateCounters(sections ? -1 : start)

		// Blocks after the edit moved: the screen's blocks are those at its position now.
		const [from = 0, to = 0] = this.viewport

		if (delta !== 0 && from > start) this.viewport = [Math.max(0, from + delta), Math.max(0, to + delta)]
		else if (delta !== 0 && to > start) {
			// Of many blocks brought (a paste, an undo), those the screen may show; measured, it is looked at again.
			const most = delta > 0 ? Math.max(to, this.viewportAt(this.scroller.scrollTop - this.origin())[1] ?? 0) : to

			this.viewport = [from, Math.max(from, Math.min(to + delta, most))]

			if (to + delta > most) this.request({ viewport: true })
		}

		// Long tables' rows on screen are found again for the blocks where they are now, and for a table whose rows
		// came or went (now, before the view holds rows it no longer has).
		if (this.tableRows.size > 0) {
			let stale = delta !== 0

			for (let k = 0; !stale && k < inserted.length && start + k < oldEnd; k++)
				stale = this.tableRows.has(start + k) && inserted[k]?.childCount !== before.child(start + k).childCount

			if (stale) {
				const top = this.scroller.scrollTop - this.origin()
				const screen = this.screen()
				const [first = 0, end = 0] = this.viewport

				this.tableRows = this.rowsOnScreen(after, first, end - 1, top - screen, top + 2 * screen)
				this.request({ viewport: true })
			}
		}
	}

	// After the body's view drew: the gaps take their blocks' height, the blocks shown are measured.
	rendered(story: StoryView): void {
		if (story !== this.main) return

		const view = story.view
		const doc = view.state.doc
		const children = view.dom.children
		const count = this.editor.body.session.state.doc.childCount
		const windows = story.windows
		const blocks = new Map<Element, number>()
		const gaps: { element: HTMLElement; from: number; to: number }[] = []

		if (children.length !== doc.childCount) return

		let at = 0
		let child = 0
		const gap = (from: number, to: number): void => {
			const element = children[child++]

			if (element instanceof HTMLElement) gaps.push({ element, from, to })
		}

		for (let w = 0; w + 1 < windows.length; w += 2) {
			const start = Math.max(at, windows[w] ?? 0)
			const end = Math.min(count, windows[w + 1] ?? 0)

			if (start > at) gap(at, start)

			for (let index = start; index < end; index++) {
				const element = children[child++]

				if (element !== undefined) blocks.set(element, index)
			}

			at = Math.max(at, end)
		}

		if (at < count) gap(at, count)

		this.gapBoxes = gaps
		this.sizeGaps()

		// A long table's gap rows take the height of their rows; its rows shown are measured. Each row's element is
		// the one the view drew for it (found by its position), never one counted among the table's elements.
		const rows = new Map<Element, Node>()
		const starts = this.starts

		for (const index of blocks.values()) {
			const shown = story.shownTables.get(index)
			const real = this.editor.body.session.state.doc.child(index)
			const start = starts.document === this.editor.body.session.state.doc ? starts.starts[index] : undefined

			if (shown === undefined || start === undefined) continue

			let r = 0

			shown.forEach((row, at) => {
				const dom = view.nodeDOM(start + 1 + at)
				const gap = gapRowCount(row)

				if (gap === undefined) {
					if (dom instanceof Element) rows.set(dom, row)

					r++

					return
				}

				let height = 0

				for (let k = r; k < r + gap && k < real.childCount; k++) height += this.rowHeight(real.child(k))

				r += gap

				const cell = dom instanceof Element ? dom.firstElementChild : null
				const css = `${String(Math.round(height))}px`

				if (cell instanceof HTMLElement && cell.style.height !== css) cell.style.height = css
			})
		}

		const observer = this.blockObserver

		if (observer !== undefined) {
			for (const element of this.blocks.keys()) if (!blocks.has(element)) observer.unobserve(element)
			for (const element of this.rows.keys()) if (!rows.has(element)) observer.unobserve(element)
			for (const element of blocks.keys()) if (!this.blocks.has(element)) observer.observe(element)
			for (const element of rows.keys()) if (!this.rows.has(element)) observer.observe(element)
		}

		this.blocks = blocks
		this.rows = rows
	}

	private sizeGaps(): void {
		for (const gap of this.gapBoxes) {
			const height = `${String(Math.round(this.heights.top(gap.to) - this.heights.top(gap.from)))}px`

			if (gap.element.style.height !== height) gap.element.style.height = height
		}
	}

	// Blocks were measured (shown, or their size changed): their heights are taken, the gaps resized, the screen
	// kept where it was.
	private measured(entries: readonly ResizeObserverEntry[]): void {
		if (this.destroyed || this.scroller.clientHeight === 0) return

		let changed = false

		for (const entry of entries) {
			const index = this.blocks.get(entry.target)
			const row = this.rows.get(entry.target)
			const height = entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height

			if (row !== undefined) this.rowHeights.set(row, height)
			if (index !== undefined && this.heights.set(index, height)) changed = true
		}

		if (!changed) return

		this.anchored(() => this.sizeGaps())
		this.request({ viewport: true })
	}

	// The scroll box changed size: a new width wraps every block anew.
	private resized(): void {
		const width = this.scroller.clientWidth

		if (this.destroyed || width === 0 || width === this.width) {
			this.request({ viewport: true })

			return
		}

		this.width = width
		this.anchored(() => {
			this.heights.reset(this.editor.body.session.state.doc, width)
			this.sizeGaps()
		})
		this.request({ viewport: true })
	}

	// Runs `change` keeping the first block on screen where it is (what changed above it moves the rest).
	private anchored(change: () => void): void {
		const top = this.scroller.getBoundingClientRect().top
		let anchor: Element | undefined
		let before = 0

		for (const element of this.blocks.keys()) {
			const rect = element.getBoundingClientRect()

			if (rect.bottom > top) {
				anchor = element
				before = rect.top

				break
			}
		}

		change()

		if (anchor !== undefined && anchor.isConnected) {
			const after = anchor.getBoundingClientRect().top

			if (Math.abs(after - before) >= 0.5) this.scroller.scrollTop += after - before
		}
	}

	// The blocks on screen are held; when some are not, those a screen around them are taken.
	private checkViewport(): void {
		const top = this.scroller.scrollTop - this.origin()
		const screen = this.screen()
		const first = this.heights.indexAt(top)
		const last = this.heights.indexAt(top + screen)
		const [from = 0, to = 0] = this.viewport
		const doc = this.editor.body.session.state.doc
		// The rows on screen of long tables: those held while the screen stays inside them.
		const over = screen * OVERSCAN_SCREENS
		const visible = this.rowsOnScreen(doc, first, last, top, top + screen)
		let rowsHeld = true

		for (const [index, [start = 0, end = 0]] of visible) {
			const [heldFrom = 0, heldTo = 0] = this.tableRows.get(index) ?? []

			if (start < heldFrom || end > heldTo) rowsHeld = false
		}

		if (first >= from && last < to && rowsHeld) return

		const next = this.viewportAt(top)
		const rows = this.rowsOnScreen(doc, first, last, top - over, top + screen + over)

		if (sameWindows(next, this.viewport) && rowsHeld) return

		this.viewport = next
		this.tableRows = rows
		this.anchored(() => this.main.redraw())
	}

	private request(work: { viewport?: boolean; caret?: boolean }): void {
		if (work.viewport === true) this.work.viewport = true
		if (work.caret === true) this.work.caret = true
		if (this.frame !== 0 || this.destroyed) return

		this.frame = requestAnimationFrame(() => {
			this.frame = 0

			const { viewport, caret } = this.work

			this.work = { viewport: false, caret: false }

			if (viewport) this.checkViewport()
			if (caret && this.activeView()?.view.hasFocus() === true) this.scrollToCaret(false)
		})
	}

	// ---- what the handle does ---------------------------------------------------------------------------------

	// The view of the story being edited (the body's when that one is not shown).
	private activeView(): StoryView | undefined {
		for (const story of this.stories.values()) if (story.story === this.editor.activeStory) return story

		return undefined
	}

	private storyAt(target: EventTarget | null): StoryView {
		let element = target instanceof Element ? target : null

		while (element !== null && element !== this.scroller) {
			const story = element instanceof HTMLElement ? this.stories.get(element) : undefined

			if (story !== undefined) return story

			element = element.parentElement
		}

		return this.main
	}

	focus(options?: { readonly keepScroll?: boolean }): void {
		;(this.activeView() ?? this.main).focus()

		if (options?.keepScroll === true) this.work.caret = false
	}

	// The editing view of story `story` while it is shown (the body's, a note's or text box's).
	viewOf(story: number): EditorView | undefined {
		for (const shown of this.stories.values()) if (shown.story === story) return shown.view

		return undefined
	}

	// `asked` by the host (a match found, a link followed): all of a selection on one line, else the caret alone.
	scrollToCaret(asked = true): void {
		const story = this.activeView() ?? this.main
		const head = story.session.state.selection.head
		let coords: { top: number; bottom: number }

		try {
			coords = story.view.coordsAtPos(head)
		} catch {
			return
		}

		const rect = this.scroller.getBoundingClientRect()
		const margin = Math.min(40, this.scroller.clientHeight / 4)

		if (coords.top < rect.top + margin) this.scroller.scrollTop -= rect.top + margin - coords.top
		else if (coords.bottom > rect.bottom - margin) this.scroller.scrollTop += coords.bottom - rect.bottom + margin

		// A drawing's caret is beside it: selecting one leaves the table where it is.
		if ((asked || !this.sideways.held) && selectedDrawingPositions(story.session.state).length === 0) this.scrollTables(story, asked)
	}

	// Tables wider than the view scroll in boxes of their own: each one the caret is in brings it into view, the
	// innermost first.
	private scrollTables({ view, session }: StoryView, asked: boolean): void {
		const { head, from, to, $from, $to } = session.state.selection
		const { node } = view.domAtPos(head)
		const element = node instanceof HTMLElement ? node : node.parentElement
		let box = element?.closest<HTMLElement>(".fo-docx-reflow-table") ?? null

		while (box !== null && this.scroller.contains(box)) {
			const most = box.scrollWidth - box.clientWidth

			if (most > 0) {
				// From the content's left edge: scrollLeft counts from the right one, down from 0, in a right to left box.
				const at = getComputedStyle(box).direction === "rtl" ? most + box.scrollLeft : box.scrollLeft
				const origin = box.getBoundingClientRect().left - at
				let start = view.coordsAtPos(head)
				let end = start

				if (asked && $from.sameParent($to)) {
					const first = view.coordsAtPos(from, 1)
					const last = view.coordsAtPos(to, -1)

					if (first.top < last.bottom && last.top < first.bottom) {
						start = first
						end = last
					}
				}

				const next = scrollSideways(
					{ scrollLeft: at, clientWidth: box.clientWidth },
					box.scrollWidth,
					0,
					start.left - origin,
					end.left - origin
				)

				if (next !== at) box.scrollLeft += next - at
			}

			box = box.parentElement?.closest<HTMLElement>(".fo-docx-reflow-table") ?? null
		}
	}

	// There are no pages here: page `index` is where that share of the document is.
	scrollToPage(index: number): void {
		const pages = Math.max(1, this.editor.pageCount)
		const block = Math.floor((Math.max(0, index) / pages) * this.heights.count)

		this.scroller.scrollTop = this.heights.top(block) + this.origin()
	}

	selectionPoints(): { readonly start: ClientPoint | undefined; readonly end: ClientPoint | undefined } {
		const story = this.activeView() ?? this.main
		const selection = story.session.state.selection
		const point = (pos: number): ClientPoint | undefined => {
			try {
				const coords = story.view.coordsAtPos(pos)

				return { x: coords.left, y: coords.bottom, height: coords.bottom - coords.top }
			} catch {
				return undefined
			}
		}

		return { start: point(selection.from), end: point(selection.to) }
	}

	dragSelectionEnd(end: "start" | "end", clientX: number, clientY: number): void {
		const hit = this.hitTest(clientX, clientY)

		if (this.handleFixed?.end !== end) {
			const selection = this.editor.selection()

			this.handleFixed = { end, fixed: end === "start" ? selection.to : selection.from }
			this.sideways.hold(this.handleFixed)
		}

		if (hit !== undefined) this.editor.selectRange(this.handleFixed.fixed, hit)
	}

	endSelectionDrag(): void {
		if (this.handleFixed !== undefined) this.sideways.letGo(this.handleFixed)

		this.handleFixed = undefined
	}

	// The position under a point on screen; editing moves to the story shown there. Not entering, the body's
	// position there (a note's or text box's place in it) and nothing else.
	hitTest(clientX: number, clientY: number, options?: { readonly enter: boolean }): HitResult | undefined {
		const enter = options?.enter !== false
		const story = enter ? this.storyAt(this.scroller.ownerDocument.elementFromPoint(clientX, clientY)) : this.main
		const pos = story.positionAt(clientX, clientY)

		if (pos === undefined) return undefined

		if (enter) this.enter(story)

		return { pos, affinity: 1, page: -1, line: -1, atom: false }
	}

	clipboardContent(): { readonly html: string; readonly text: string } | undefined {
		return (this.activeView() ?? this.main).clipboardContent()
	}

	deleteSelection(): boolean {
		return (this.activeView() ?? this.main).deleteSelection()
	}

	paste(content: PastedContent): boolean {
		return (this.activeView() ?? this.main).paste(content)
	}

	selectAll(): boolean {
		return (this.activeView() ?? this.main).selectAll()
	}

	// ---- presses on objects ----------------------------------------------------------------------------------

	// What a press at `target` hits: an object's element, a commented range, a content control.
	private hitAt(target: EventTarget | null, clientX: number, clientY: number): ObjectHit | undefined {
		let element = target instanceof Element ? target : null
		// The innermost control around the paragraph pressed was asked: form commands act on no outer one.
		let block = false

		while (element !== null && element !== this.scroller) {
			const comment = element instanceof HTMLElement ? element.dataset["foComment"] : undefined

			if (comment !== undefined && this.hiddenComments?.has(comment) === false) {
				const anchor = docxComments(this.editor).anchor(comment)
				const story = this.storyAt(element)

				return {
					kind: "commentMarker",
					story: anchor?.story ?? story.story,
					pos: anchor?.from ?? story.positionAt(clientX, clientY) ?? 0,
					part: comment
				}
			}

			const found = this.targets.get(element)

			if (found !== undefined) {
				const pos = found.getPos()

				if (pos === undefined) return undefined
				if (found.session.state.doc.nodeAt(pos)?.type !== docxSchema.nodes.sdt) return this.objectHit(found, pos)

				const hit = block ? undefined : this.blockControlHit(found, pos)

				if (hit !== undefined && onText(element, clientX, clientY)) return hit

				block = true
			}

			// A note's or text box's own text: a press on it is a press on the text.
			if (this.mounts.has(element)) return undefined

			element = element.parentElement
		}

		return undefined
	}

	private objectHit(found: Target, pos: number): ObjectHit | undefined {
		const session = found.session
		const story = session.story.story.index
		const doc = session.state.doc

		if (found.kind === "field") {
			// A legacy form field is a control (a check box, a list); other fields are fields.
			const node = doc.nodeAt(pos)
			const field = node === null ? undefined : legacyFieldOf(session.story.part, node)

			if (field !== undefined && field.type !== "FORMTEXT")
				return {
					kind: "control",
					story,
					pos,
					// A caret there is in the content control ending there.
					...(inlineControlAround(session.story.part, doc, pos, pos) === undefined ? {} : { atom: true as const }),
					part: field.type === "FORMCHECKBOX" ? "checkbox" : "list"
				}

			return { kind: "field", story, pos }
		}

		if (found.kind === "control") {
			const part = session.story.part
			// The control at `pos` starts there: not one ending there. The caret goes to its start.
			const around = inlineControlAround(part, doc, pos, pos + 1)

			// Pressed on its own text after a control it starts with.
			if (around === undefined || (found.mark !== undefined && controlKey(around.holder) !== controlKey(found.mark))) return undefined

			const press = controlPress(part, doc, around, around.from)

			return press === undefined ? undefined : { kind: "control", story, ...press }
		}

		// A note's reference shows the note itself here: a press on it is a press on the text.
		if (found.kind === "noteRef") return undefined

		return { kind: found.kind, story, pos }
	}

	// The control around paragraphs whose node is at `pos`.
	private blockControlHit(found: Target, pos: number): ObjectHit | undefined {
		const session = found.session
		const part = session.story.part
		const doc = session.state.doc
		const around = blockControlAround(part, doc, pos + 1, pos + 1)
		const press = around === undefined ? undefined : controlPress(part, doc, around, pos + 1)

		// A control in this one where the caret goes would take the commands.
		return press === undefined || controlAround(part, doc, press.pos, press.pos)?.pos !== around?.pos
			? undefined
			: { kind: "control", story: session.story.story.index, ...press }
	}

	// Calls the app's handler for the object at a press; true when it took it, editing then in the object's story
	// (one only shown is made editable), which the app acts on after this event.
	private pressObject(event: PointerEvent, clicks: number): boolean {
		const interactions = this.options.interactions
		const hit = interactions === undefined ? undefined : this.hitAt(event.target, event.clientX, event.clientY)
		const handler = hit === undefined ? undefined : interactions?.[hit.kind]

		if (hit === undefined || handler === undefined) return false

		const press: DocxObjectPress = {
			hit,
			page: -1,
			x: 0,
			y: 0,
			clientX: event.clientX,
			clientY: event.clientY,
			pointerType: event.pointerType,
			pointerId: event.pointerId,
			clicks,
			shiftKey: event.shiftKey
		}

		if (!handler(press)) return false
		if (this.editor.activeStory !== hit.story) this.editor.enterStory(hit.story, -1)

		return true
	}

	// A mouse press on an object goes to its handler before the caret moves (as on the pages); a touch is a tap
	// once it ends where it began.
	private pointerDown(event: PointerEvent): void {
		this.sideways.press(event.pointerId)

		// Control+click on a Mac opens the context menu.
		if (event.button !== 0 || (this.options.apple && event.pointerType === "mouse" && event.ctrlKey)) return

		if (event.pointerType === "touch") {
			this.press = pressOf(event)

			return
		}

		if (this.pressObject(event, event.detail > 0 ? event.detail : 1)) {
			event.preventDefault()
			event.stopPropagation()
			this.focus()
		}
	}

	private pointerUp(event: PointerEvent): void {
		const press = this.press

		this.press = undefined

		if (isTap(press, event) && this.pressObject(event, 1)) event.preventDefault()
	}

	// ---- the rest ---------------------------------------------------------------------------------------------

	update(options: ReflowViewOptions): void {
		const previous = this.options

		this.options = options

		if (options.readOnly !== previous.readOnly) {
			for (const story of this.stories.values()) story.refreshReadOnly()

			if (!options.readOnly) this.warmUp()
		}

		if (options.label !== previous.label || options.describedBy !== previous.describedBy)
			for (const story of this.stories.values()) story.view.setProps({})
		if (options.marks !== previous.marks) this.main.redraw()

		const labels = options.markLabels ?? DOCX_MARK_LABELS
		const before = previous.markLabels ?? DOCX_MARK_LABELS

		if (
			(this.editor.formattingMarks && labels !== before && !sameLabels(labels, before)) ||
			!sameReadingLabels(this.readingLabels, previous.readingLabels ?? DOCX_READING_LABELS)
		)
			this.refresh()
	}

	get readingLabels(): DocxReadingLabels {
		return this.options.readingLabels ?? DOCX_READING_LABELS
	}

	// The labels formatting marks are drawn with while the editor shows them (Show/Hide ¶), else undefined.
	get formattingMarks(): DocxMarkLabels | undefined {
		return this.editor.formattingMarks ? (this.options.markLabels ?? DOCX_MARK_LABELS) : undefined
	}

	// Formatting marks shown or not on the view (its stylesheet draws some of them); true when that changed.
	private showMarks(): boolean {
		const shown = this.editor.formattingMarks

		if ((this.scroller.dataset["foMarks"] !== undefined) === shown) return false

		if (shown) this.scroller.dataset["foMarks"] = ""
		else delete this.scroller.dataset["foMarks"]

		return true
	}

	// The revision view (tracked changes shown inline, or the text as it will be or was), and the changes the Markup
	// view leaves unmarked (Show Markup); true when either changed.
	private showRevisions(): boolean {
		const shown = REVISION_VIEWS[this.editor.view] ?? "final"
		const marks = this.editor.revisionMarks
		let changed = false

		if (this.scroller.dataset["foRevisions"] !== shown) {
			this.scroller.dataset["foRevisions"] = shown
			changed = true
		}

		if (marks !== this.marksShown) {
			// Equations and tables are drawn anew only for other marks of changes.
			if (!sameRevisionMarks(marks, this.marksShown)) changed = true

			this.marksShown = marks
			this.showUnmarked()
		}

		return changed
	}

	// What Show Markup hides, as the pages show it: inserted and deleted text unmarked (all of it, or its hidden
	// reviewers'), plain as the pages lay it out, and commented text unhighlighted (every comment, or the threads of
	// its hidden reviewers), a press on it no comment's. One stylesheet of this view's own: marks carry their author
	// (data-fo-author), commented text its comment (data-fo-comment).
	private showUnmarked(): void {
		const marks = this.marksShown
		const any = `.fo-docx-reflow[data-fo-reflow-view="${String(this.id)}"]`
		const markup = `.fo-docx-reflow[data-fo-revisions="markup"][data-fo-reflow-view="${String(this.id)}"]`
		const authors = marks.insertionsDeletions ? [...marks.hiddenAuthors].map(name => `[data-fo-author=${cssString(name)}]`) : [""]
		const hidden = new Set<string>()

		if (marks.comments !== false && marks.hiddenAuthors.size > 0) {
			for (const thread of docxComments(this.editor).threads()) {
				if (commentShown(marks, thread.comment.author)) continue

				hidden.add(thread.id)

				for (const reply of thread.replies) hidden.add(reply.id)
			}
		}

		this.hiddenComments = marks.comments === false ? undefined : hidden

		const comments = marks.comments === false ? [""] : [...hidden].map(id => `[data-fo-comment=${cssString(id)}]`)
		const rules: string[] = []

		if (authors.length > 0) {
			rules.push(
				`${authors.map(author => `${markup} :is(.fo-docx-reflow-ins, .fo-docx-reflow-del)${author}`).join(",\n")} {\n\t--fo-reflow-change: inherit;\n\tcolor: inherit;\n\ttext-decoration: none;\n}\n`
			)
		}

		if (comments.length > 0) {
			rules.push(
				`${comments.map(comment => `${any} .fo-docx-reflow-comment${comment}`).join(",\n")} {\n\t--fo-reflow-comment: transparent;\n\tcursor: auto;\n}\n`,
				`${comments.map(comment => `${any} .fo-docx-reflow-comment-ref${comment}`).join(",\n")} {\n\tdisplay: none;\n}\n`
			)
		}

		const rule = rules.join("")

		if (rule === "") {
			this.marksSheet?.remove()
			this.marksSheet = undefined

			return
		}

		this.scroller.dataset["foReflowView"] = String(this.id)

		if (this.marksSheet === undefined) {
			this.marksSheet = this.scroller.ownerDocument.createElement("style")
			this.scroller.prepend(this.marksSheet)
		}

		this.marksSheet.textContent = rule
	}

	get equationView(): OmmlRevisionView {
		return equationViewOf(this.editor)
	}

	// Once editable, the code a first keystroke runs is compiled while the page is idle (once).
	private warmUp(): void {
		if (this.warmed || this.options.readOnly || this.editor.body.session.readOnly) return

		this.warmed = true

		const run = (): void => {
			if (!this.destroyed) this.editor.body.session.warmUp()
		}

		scheduleIdle(run, { timeout: 2000 })
	}

	// Before the view is taken out of the document (see EditSink.releaseFocus).
	releaseFocus(): void {
		if (this.scroller.dataset["foFocused"] !== undefined) handFocus(this.editor)
	}

	destroy(): void {
		this.destroyed = true

		if (this.scroller.dataset["foFocused"] !== undefined) handFocus(this.editor)

		this.stopListening()
		this.editor.setHeadersShown(true)

		for (const cleanup of this.cleanups) cleanup()

		if (this.frame !== 0) cancelAnimationFrame(this.frame)

		this.blockObserver?.disconnect()
		this.boxObserver?.disconnect()

		for (const story of [...this.stories.values()]) if (story !== this.main) story.destroy()

		this.main.destroy()
		this.content.remove()
		this.marksSheet?.remove()
		releaseGapText()
	}
}
