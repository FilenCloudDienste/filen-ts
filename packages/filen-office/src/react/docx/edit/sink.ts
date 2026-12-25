import type { Node, NodeType, ResolvedPos } from "prosemirror-model"
import { NodeSelection, Selection, TextSelection, type EditorState } from "prosemirror-state"
import { EditorView, type MarkViewConstructor, type NodeView, type NodeViewConstructor, type ViewMutationRecord } from "prosemirror-view"
import { docxSchema, equationTree, isWriteCommand } from "../../../core/docx/edit/index"
import type { StoryPart } from "../../../core/docx/model/index"
import { RevisionFlag, type RevisionView } from "../../../core/docx/model/kinds"
import {
	besideNode,
	docxKeyBindings,
	docxKeyFor,
	outlineLevels,
	type DocxKeyBindings,
	type DocxKeyRun,
	type PagedEditor
} from "../../../core/docx/paged/index"
import { ZERO_WIDTH_ATOMS } from "../../../core/docx/edit/schema"
import { drawingName } from "../../../core/docx/objects/edit"
import type { OmmlRevisionView } from "../../../core/math/index"
import { clusterStart, nextCluster } from "../../../core/text/index"
import { paintMath } from "../paint/math"
import { attrText, clipboardMemory, fieldText, plainSlice, plainText, safeClipboardHtml, symbolText, type PastedContent } from "./clipboard"
import { equationViewOf } from "./equations"
import { HiddenText, readRevision, readRevisions } from "./hidden"
import { DOCX_READING_LABELS, sameReadingLabels, showHeadingLevel, type DocxReadingLabels } from "./reading"
import { focusView, StoryInput, textboxAttributes, viewPlugins } from "./storyInput"
import {
	blockIndex,
	fillSmallGaps,
	gapRowCount,
	mergeWindows,
	rowsAround,
	escapesToHost,
	isGap,
	handFocus,
	releaseGapText,
	takeFocus,
	unreadSelection,
	windowAround,
	windowedState
} from "./window"
import { scheduleIdle } from "@filen/shared/dom/scheduleIdle"

export { DOCX_READING_LABELS, plainSlice, plainText, safeClipboardHtml, type DocxReadingLabels }

// The input sink of paged editing: a real ProseMirror view that holds focus and receives all input (keys,
// beforeinput, IME composition, clipboard, drag and drop) while the pages show the document. It is invisible
// and holds only the top-level blocks around the selection: each run of other blocks is one gap paragraph of
// the same size (never rendered), so positions are the document's, a transaction from the view applies to the
// session's state step for step, and a keystroke costs the same however long the document. It is moved so its
// own caret sits where the caret is painted, which is where IME candidate windows and magnifiers anchor.

export interface EditSinkOptions {
	// The accessible name of the editing area.
	readonly label: string
	// The id of an element describing it (how to leave it from the keyboard).
	readonly describedBy?: string
	readonly readOnly?: boolean
	// Cmd (Apple platforms) or Ctrl as the shortcut modifier.
	readonly apple?: boolean
	// In the desktop app: the shortcuts the browser owns are the editor's (DocxKey.desktop). Read for the default
	// keys only.
	readonly desktop?: boolean
	// The Word keys in effect (DOCX_KEYS' ids), read at each key press; Word's on this platform without it.
	readonly keyBindings?: () => DocxKeyBindings | undefined
	// Top-level blocks held on each side of the selection's ends (default 20).
	readonly window?: number
	// The painted caret on screen (client px) and the width of its column, or undefined when it is not drawn.
	readonly caretClientRect: () =>
		| { readonly left: number; readonly top: number; readonly height: number; readonly width?: number }
		| undefined
	// Page Up / Page Down.
	readonly pageMove?: (dir: 1 | -1, extend: boolean) => boolean
	// The app's find (Mod+F), with its replace row (Ctrl+H): the browser's would search the hidden text.
	readonly onFind?: (replace: boolean) => void
	// Word's Go To (Ctrl+G); without it the key finds.
	readonly onGoTo?: () => void
	// The words references the text shows as no text are read with (English by default).
	readonly readingLabels?: DocxReadingLabels
}

const DEFAULT_WINDOW = 20
// Rows of a long table held on each side of the selection's ends.
const ROW_MARGIN = 20
// Inline atoms that are characters.
const CHARACTERS: ReadonlySet<NodeType> = new Set([
	docxSchema.nodes.tab,
	docxSchema.nodes.break,
	docxSchema.nodes.hyphen,
	docxSchema.nodes.symbol
])

function element<K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K] {
	return document.createElement(tag)
}

// Inline atoms as text a screen reader or a keyboard's text context can use.
function atom(text: (node: Node) => string, tag: "span" | "br" = "span"): NodeViewConstructor {
	return node => {
		const dom = element(tag)

		if (tag === "span") dom.textContent = text(node)

		dom.contentEditable = "false"

		return { dom, ignoreMutation: () => true }
	}
}

// A run of blocks the view does not hold.
function gapParagraph(): NodeView {
	return { dom: element("p"), update: (next: Node) => isGap(next), ignoreMutation: () => true }
}

// Rows of a long table the view does not hold (one gap row for each run of them).
function gapRow(): NodeView {
	return { dom: element("tr"), update: (next: Node) => gapRowCount(next) !== undefined, ignoreMutation: () => true }
}

// The input view's nodes. Paragraphs, note and comment references, drawings and equations read the sink's layout and
// words, rows and cells the revision view: EditSink makes those, the entries here are placeholders.
export const NODE_VIEWS: Readonly<Record<string, NodeViewConstructor>> = {
	paragraph: gapParagraph,
	table: () => {
		const dom = element("table")
		const contentDOM = element("tbody")

		dom.appendChild(contentDOM)

		return { dom, contentDOM }
	},
	table_row: gapRow,
	table_cell: () => ({ dom: element("td") }),
	sdt: () => {
		const dom = element("div")

		return { dom, contentDOM: dom }
	},
	locked_block: node => {
		const dom = element("div")

		dom.contentEditable = "false"
		dom.textContent = typeof node.attrs["text"] === "string" ? node.attrs["text"] : ""

		return { dom, ignoreMutation: () => true }
	},
	tab: atom(() => "\t"),
	break: atom(() => "", "br"),
	hyphen: atom(node => (node.attrs["soft"] === true ? "­" : "‑")),
	symbol: atom(symbolText),
	note_ref: atom(() => ""),
	comment_ref: atom(() => ""),
	drawing: atom(() => ""),
	run_object: atom(attrText("text")),
	field: atom(fieldText),
	marker: atom(() => ""),
	// A field character of a field spanning paragraphs: its result is the text around it.
	field_char: atom(() => ""),
	math: atom(() => ""),
	proof_err: atom(() => ""),
	rendered_break: atom(() => ""),
	opaque_inline: atom(attrText("text"))
}

// A drawing: an image named by its alternative text (else its title), or nothing to read without one. Made
// anew when its node changes (an alt text edit), as every atom here.
function drawingView(editor: PagedEditor): NodeViewConstructor {
	return node => {
		const dom = element("span")
		const name = drawingName(editor.session.context, node)

		dom.contentEditable = "false"

		if (name !== "") {
			dom.setAttribute("role", "img")
			dom.setAttribute("aria-label", name)
		}

		return { dom, ignoreMutation: () => true }
	}
}

// Whether `mutation` is one of `dom`'s own attributes (aria-hidden, the view's own write).
function ownAttribute(dom: HTMLElement, mutation: ViewMutationRecord): boolean {
	return mutation.type === "attributes" && mutation.target === dom
}

// A row or cell, kept from being read while the revision view hides it.
function revisedView(tag: "tr" | "td", editor: PagedEditor): (node: Node) => NodeView {
	return node => {
		const dom = element(tag)

		readRevision(dom, node.attrs["revision"] as number, editor.view)

		return {
			dom,
			contentDOM: dom,
			update(next: Node) {
				if (next.type !== node.type || gapRowCount(next) !== undefined) return false

				readRevision(dom, next.attrs["revision"] as number, editor.view)

				return true
			},
			ignoreMutation: mutation => ownAttribute(dom, mutation)
		}
	}
}

// What a refresh of the reading reads: the views it brings up to date share it (the styles' outline levels and
// numbering are read once for all of them).
interface ReadPass {
	readonly editor: PagedEditor
	readonly labels: DocxReadingLabels
	// A paragraph's outline level (0–8; 9 or undefined: body text).
	readonly level: (node: Node) => number | undefined
	// Whether a paragraph may draw a list marker (numbering of its own or of its style).
	readonly numbered: (node: Node) => boolean
}

// Views whose reading follows the layout (a list item's number, a note's mark), the styles (a heading's level) or
// the host's words, which change without their nodes: brought up to date after each layout. `moved`: only the blocks
// held changed since, so a view still where it was read is up to date.
interface ReadView {
	refresh(pass: ReadPass, moved?: boolean): void
}

interface ReadViews {
	readonly views: Set<ReadView>
	pass(): ReadPass
}

// Positions are read only out of ProseMirror's updates (getPos is unreliable during one).
function positionOf(getPos: () => number | undefined): number | undefined {
	try {
		return getPos()
	} catch {
		return undefined
	}
}

// The list markers paragraphs read (their elements are the input view's, never ProseMirror's).
const MARKERS = new WeakSet<object>()

// A paragraph: a heading (role and level) where it has an outline level, its list marker read before its text.
// The text is in an inner element so the marker can stand before it outside ProseMirror's content.
class ParagraphView implements NodeView {
	readonly dom = element("p")
	readonly contentDOM = element("span")
	private node: Node
	private marker: HTMLSpanElement | undefined
	private readAt: number | undefined
	private readonly getPos: () => number | undefined
	private readonly reads: ReadViews

	constructor(node: Node, getPos: () => number | undefined, reads: ReadViews) {
		this.node = node
		this.getPos = getPos
		this.reads = reads
		// Right-to-left paragraphs: the browser's own caret motion and IME follow the text's direction.
		this.dom.dir = "auto"
		this.dom.appendChild(this.contentDOM)
		reads.views.add(this)
		this.refresh(reads.pass())
	}

	update(next: Node): boolean {
		if (next.type !== this.node.type || isGap(next)) return false

		this.node = next
		this.heading(this.reads.pass())

		return true
	}

	refresh(pass: ReadPass, moved = false): void {
		const pos = positionOf(this.getPos)

		if (moved && pos === this.readAt) return

		this.readAt = pos
		this.heading(pass)

		if (pos === undefined) return

		this.setMarker(pass.numbered(this.node) ? pass.editor.geometry.markerText(pos + 1) : "")
	}

	ignoreMutation(mutation: ViewMutationRecord): boolean {
		if (mutation.type === "selection") return false

		if (MARKERS.has(mutation.target) || (this.marker?.contains(mutation.target) ?? false)) return true

		if (mutation.target !== this.dom) return false

		if (mutation.type === "attributes") return true

		return mutation.type === "childList" && [...mutation.addedNodes, ...mutation.removedNodes].every(added => MARKERS.has(added))
	}

	destroy(): void {
		this.reads.views.delete(this)
	}

	private heading(pass: ReadPass): void {
		showHeadingLevel(this.dom, pass.level(this.node))
	}

	private setMarker(text: string): void {
		const marker = this.marker

		if (text === "") {
			if (marker !== undefined) {
				marker.remove()
				this.marker = undefined
			}

			return
		}

		if (marker !== undefined) {
			if (marker.textContent !== text) marker.textContent = text

			return
		}

		const created = element("span")

		created.contentEditable = "false"
		created.textContent = text
		MARKERS.add(created)
		this.dom.insertBefore(created, this.contentDOM)
		this.marker = created
	}
}

// A footnote or endnote reference: its mark as drawn (a number, a symbol), named as a note reference.
class NoteRefView implements NodeView {
	readonly dom = element("span")
	private readonly node: Node
	private readAt: number | undefined
	private readonly getPos: () => number | undefined
	private readonly reads: ReadViews

	constructor(node: Node, getPos: () => number | undefined, reads: ReadViews) {
		this.node = node
		this.getPos = getPos
		this.reads = reads
		this.dom.contentEditable = "false"
		this.dom.setAttribute("role", "doc-noteref")
		reads.views.add(this)
		this.refresh(reads.pass())
	}

	refresh(pass: ReadPass, moved = false): void {
		const pos = positionOf(this.getPos)

		if (moved && pos === this.readAt) return

		this.readAt = pos

		const mark = pos === undefined ? "" : pass.editor.geometry.atomText(pos)
		const kind = this.node.attrs["kind"] === "endnote" ? pass.labels.endnote : pass.labels.footnote
		const name = mark === "" ? kind : `${kind} ${mark}`

		if (this.dom.textContent !== mark) this.dom.textContent = mark
		if (this.dom.getAttribute("aria-label") !== name) this.dom.setAttribute("aria-label", name)
	}

	ignoreMutation(): boolean {
		return true
	}

	destroy(): void {
		this.reads.views.delete(this)
	}
}

// A comment's anchor: zero width on the pages, read as a comment.
class CommentRefView implements NodeView {
	readonly dom = element("span")
	private readonly reads: ReadViews

	constructor(reads: ReadViews) {
		this.reads = reads
		this.dom.contentEditable = "false"
		this.dom.setAttribute("role", "img")
		reads.views.add(this)
		this.refresh(reads.pass())
	}

	refresh(pass: ReadPass): void {
		if (this.dom.getAttribute("aria-label") !== pass.labels.comment) this.dom.setAttribute("aria-label", pass.labels.comment)
	}

	ignoreMutation(): boolean {
		return true
	}

	destroy(): void {
		this.reads.views.delete(this)
	}
}

// An equation: the MathML the pages paint, in the revision view shown; nothing to read when it has none.
class MathView implements NodeView {
	readonly dom = element("span")
	private readonly node: Node
	private readonly part: StoryPart
	private readonly reads: ReadViews
	private shown: OmmlRevisionView | undefined
	private tree: ReturnType<typeof equationTree> = null

	constructor(node: Node, part: StoryPart, reads: ReadViews) {
		this.node = node
		this.part = part
		this.reads = reads
		this.dom.contentEditable = "false"
		reads.views.add(this)
		this.refresh(reads.pass())
	}

	refresh(pass: ReadPass): void {
		const view = equationViewOf(pass.editor)

		if (view === this.shown) return

		this.shown = view

		const tree = equationTree(this.node, this.part, view)

		if (tree === this.tree) return

		this.tree = tree
		this.dom.replaceChildren()

		if (tree === null) return

		try {
			this.dom.appendChild(paintMath(tree, this.dom.ownerDocument))
		} catch {
			// A tree that cannot be painted reads as nothing.
		}
	}

	ignoreMutation(): boolean {
		return true
	}

	destroy(): void {
		this.reads.views.delete(this)
	}
}

// Tracked changes as the elements assistive technology announces as insertions and deletions.
const REVISIONS: Readonly<Record<string, { readonly tag: "ins" | "del"; readonly flag: number } | undefined>> = {
	insertion: { tag: "ins", flag: RevisionFlag.Inserted },
	move_to: { tag: "ins", flag: RevisionFlag.MovedTo },
	deletion: { tag: "del", flag: RevisionFlag.Deleted },
	move_from: { tag: "del", flag: RevisionFlag.MovedFrom }
}

// Marks as elements; a tracked change is kept from being read while the revision view hides it.
function markViews(editor: PagedEditor): Record<string, MarkViewConstructor> {
	return Object.fromEntries(
		Object.keys(docxSchema.marks).map(name => {
			const revision = REVISIONS[name]

			if (revision === undefined) return [name, () => ({ dom: element("span") })]

			return [
				name,
				() => {
					const dom = element(revision.tag)

					readRevision(dom, revision.flag, editor.view)

					return { dom, ignoreMutation: (mutation: ViewMutationRecord) => ownAttribute(dom, mutation) }
				}
			]
		})
	)
}

export class EditSink implements ReadViews {
	readonly element: HTMLDivElement
	readonly view: EditorView
	private readonly editor: PagedEditor
	private readonly options: EditSinkOptions
	private readonly windowSize: number
	// The session's state the view's was made from, the top-level blocks the view holds ([from, to) index
	// ranges, ascending) and its gap paragraphs (kept while their size does not change).
	private real: EditorState
	private windows: readonly number[] = []
	private gaps: readonly Node[] = []
	private offsetX = 0
	private offsetY = 0
	// Transactions, commands, input, composition and the clipboard, as the reflowed view's.
	private readonly input: StoryInput
	private readOnlyOption: boolean
	private label: string
	private describedBy: string | undefined
	private readOnlyShown: boolean
	// The input view's font size and width as last set (px, client space).
	private lineHeight = 0
	private width = 0
	private readonly stopListening: () => void
	private warmed = false
	private destroyed = false
	// Focus as the view's own events tell it (a view taken out of the document hears no blur).
	private hasFocus = false
	// The views whose reading follows the layout, styles or words, and what they read (until the next event).
	readonly views = new Set<ReadView>()
	private readingLabels: DocxReadingLabels
	private readPass: ReadPass | undefined
	// The layout, styles, words or blocks held changed since the views were last brought up to date.
	private readingStale = false
	// The revision view the tracked changes are read in.
	private revisionView: RevisionView
	private readonly hiddenText = new HiddenText()

	constructor(editor: PagedEditor, parent: HTMLElement, options: EditSinkOptions) {
		this.editor = editor
		this.options = options
		this.input = new StoryInput({
			editor,
			// The last copy or cut (pasted back, it goes in whole).
			clipboard: clipboardMemory(editor),
			session: () => editor.session,
			view: () => this.view,
			readOnly: () => this.readOnly,
			sync: force => this.sync(force),
			readSelection: () => this.readSelection(this.view),
			escape: () => {
				// Out of a header, footer or note, back to the body.
				if (editor.activeStory === editor.body.session.story.story.index) return false

				editor.exitStory()

				return true
			}
		})
		this.windowSize = Math.max(1, options.window ?? DEFAULT_WINDOW)
		this.element = element("div")
		this.element.className = "fo-docx-sink"
		parent.appendChild(this.element)

		this.readOnlyOption = options.readOnly === true
		this.label = options.label
		this.describedBy = options.describedBy
		this.readOnlyShown = this.readOnly
		this.real = editor.state
		this.readingLabels = options.readingLabels ?? DOCX_READING_LABELS
		this.revisionView = editor.view

		const row = revisedView("tr", editor)

		this.view = new EditorView(this.element, {
			state: this.viewState(editor.state),
			editable: () => !this.readOnly,
			dispatchTransaction: tr => this.input.dispatch(tr),
			// History's undo is below (beforeinput, the keys).
			plugins: viewPlugins(editor.state),
			nodeViews: {
				...NODE_VIEWS,
				paragraph: (node, _view, getPos) => (isGap(node) ? gapParagraph() : new ParagraphView(node, getPos, this)),
				note_ref: (node, _view, getPos) => new NoteRefView(node, getPos, this),
				comment_ref: () => new CommentRefView(this),
				drawing: drawingView(editor),
				math: node => new MathView(node, editor.session.story.part, this),
				table_row: node => (gapRowCount(node) === undefined ? row(node) : gapRow()),
				table_cell: revisedView("td", editor)
			},
			markViews: markViews(editor),
			decorations: state => this.hiddenText.decorations(editor.session, editor.formattingMarks, state.doc),
			...this.input.clipboardProps(() => {
				const state = this.editor.state
				const { from, to } = state.selection

				return plainText(state.doc, from, to, pos => this.editor.geometry.markerText(pos), this.editor.view)
			}),
			// The pages scroll to the painted caret; the sink never scrolls anything.
			handleScrollToSelection: () => true,
			handleKeyDown: (view, event) => this.keyDown(view, event),
			handleDOMEvents: {
				keydown: (view, event) => {
					this.input.keyEvent(event)

					// An Escape the editor does not take (no format painter, the body being edited) is the host's (it
					// closes a dialog or the editor): ProseMirror's own key handling would prevent it.
					if (escapesToHost(editor, event)) return true

					// Read-only, the view is not editable and ProseMirror's own key handling is off: selection keys only.
					return view.editable ? false : this.readOnlyKeyDown(view, event)
				},
				keyup: (_view, event) => {
					this.input.keyEvent(event)

					return false
				},
				beforeinput: (view, event) => this.input.beforeInput(view, event),
				// The document's selection, not the view's (whose gaps hold no content).
				copy: (_view, event) => this.input.copyEvent(event, false),
				cut: (_view, event) => this.input.copyEvent(event, true),
				focus: () => {
					this.hasFocus = true

					return false
				},
				blur: () => {
					this.hasFocus = false

					return false
				},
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
			attributes: () => textboxAttributes(this.label, this.describedBy, this.readOnly)
		})

		// Commands from a toolbar change the session without the view, and editing can move to another story
		// (a header): the view follows.
		this.stopListening = editor.subscribe(event => {
			this.readPass = undefined

			// Pages only evicted or laid out again show what they did.
			if (event.type === "pages" ? event.swapped !== true : event.type !== "selection") this.readingStale = true

			if (event.type === "pages") {
				if (event.final) {
					this.warmUp()

					// Behind the session's state it reads old positions: brought up to date in sync().
					if (this.readingStale && this.real === editor.state) this.refreshReading()
				}

				return
			}

			this.readShownRevisions()

			if (this.input.applying) return

			if (this.real !== editor.state) {
				if (event.type === "story") this.windows = []

				this.sync()
			}

			this.refreshReadOnly()

			// The styles changed, or formatting marks (hidden text with them) are shown or not.
			if (!this.hiddenText.holds(editor.session, editor.formattingMarks)) this.view.setProps({})
		})

		if (editor.layout.final) this.warmUp()

		// Shown in place of a view that had focus: typing goes on here.
		if (takeFocus(editor)) this.focus()
	}

	// Read-only: the host's option or the story's session (a gate, a text box).
	get readOnly(): boolean {
		return this.readOnlyOption || this.editor.session.readOnly
	}

	// The accessible name and description, as the host's change (a rename, the language, writability): the view's
	// attributes are brought up to date only when one of them changed.
	setLabels(label: string, describedBy: string | undefined): void {
		if (label === this.label && describedBy === this.describedBy) return

		this.label = label
		this.describedBy = describedBy
		this.view.setProps({})
	}

	// The words references are read with, as the host's change (the language).
	setReadingLabels(labels: DocxReadingLabels): void {
		if (sameReadingLabels(labels, this.readingLabels)) return

		this.readingLabels = labels
		this.readPass = undefined
		this.refreshReading()
	}

	// What the reading views read now: made once until the next editor event.
	pass(): ReadPass {
		if (this.readPass !== undefined) return this.readPass

		const editor = this.editor
		const session = editor.session
		const formats = session.formats
		const styleNumbered = new Map<string | null, boolean>()
		const numbered = (node: Node): boolean => {
			if (node.attrs["numId"] !== null) return true

			const styleId = node.attrs["styleId"] as string | null
			let known = styleNumbered.get(styleId)

			if (known === undefined) {
				known = formats.styleParagraph(styleId).props.numbering !== undefined
				styleNumbered.set(styleId, known)
			}

			return known
		}

		this.readPass = { editor, labels: this.readingLabels, level: outlineLevels(session), numbered }

		return this.readPass
	}

	// Tracked changes the pages leave out in the revision view shown are not read.
	private readShownRevisions(): void {
		const view = this.editor.view

		if (view === this.revisionView) return

		this.revisionView = view
		readRevisions(this.view.dom, view)
	}

	// Brings the reading views up to date with the layout, styles and words, or with the blocks held alone (`moved`).
	private refreshReading(moved = false): void {
		// The view behind the session's state (an edit laid out before it is shown) reads old positions.
		this.readingStale = this.real !== this.editor.state

		if (this.destroyed || this.views.size === 0) return

		const pass = this.pass()

		for (const view of this.views) view.refresh(pass, moved)
	}

	setReadOnly(readOnly: boolean): void {
		this.readOnlyOption = readOnly
		this.refreshReadOnly()

		if (!readOnly) this.warmUp()
	}

	// Once laid out and editable, the code a first keystroke runs is compiled while the page is idle (see
	// DocxEditorSession.warmUp): once.
	private warmUp(): void {
		if (this.warmed || this.readOnly) return

		this.warmed = true

		const run = (): void => {
			if (!this.destroyed && !this.readOnly) this.editor.body.session.warmUp()
		}

		scheduleIdle(run, { timeout: 2000 })
	}

	// The view's editability and attributes follow read-only.
	private refreshReadOnly(): void {
		const readOnly = this.readOnly

		if (readOnly === this.readOnlyShown) return

		this.readOnlyShown = readOnly
		this.view.setProps({})
	}

	// Before the view is taken out of the document (a host's layout cleanup, ahead of the removal, which blurs it
	// in some browsers): focus it holds goes on in the view shown in its place.
	releaseFocus(): void {
		if (this.view.hasFocus()) handFocus(this.editor)
	}

	destroy(): void {
		this.destroyed = true

		if (this.hasFocus) handFocus(this.editor)

		this.stopListening()
		this.view.destroy()
		this.element.remove()
		releaseGapText()
	}

	focus(): void {
		focusView(this.view)
	}

	get focused(): boolean {
		return this.view.hasFocus()
	}

	// The selection as a copy writes it (the same HTML and text as a copy event), or undefined when it is
	// empty. For an app's own Cut and Copy commands (menus, touch), which write the system clipboard itself.
	clipboardContent(): { readonly html: string; readonly text: string } | undefined {
		return this.input.clipboardContent()
	}

	// Deletes the selection (the second half of an app's Cut); false when read-only or nothing is selected.
	deleteSelection(): boolean {
		return this.input.deleteSelection()
	}

	// Pastes what an app read from the system clipboard (StoryInput.paste); false when read-only or there is
	// nothing to paste.
	paste(content: PastedContent): boolean {
		return this.input.paste(content)
	}

	selectAll(): boolean {
		return this.input.selectAll()
	}

	get composing(): boolean {
		return this.view.composing
	}

	// Sizes the sink's text like the painted caret's line (IME windows take the caret's height) and its
	// column, and moves it so its own caret lies on the painted one.
	align(): void {
		const target = this.options.caretClientRect()

		if (target === undefined) return

		const style = this.element.style
		const lineHeight = Math.round(target.height * 10) / 10
		const width = target.width === undefined ? 0 : Math.max(1, Math.round(target.width))

		if (lineHeight > 0 && lineHeight !== this.lineHeight) {
			this.lineHeight = lineHeight
			style.fontSize = `${String(Math.round((lineHeight / 1.2) * 10) / 10)}px`
			style.lineHeight = `${String(lineHeight)}px`
			style.height = `${String(lineHeight)}px`
		}

		if (width > 0 && width !== this.width) {
			this.width = width
			style.width = `${String(width)}px`
		}

		let coords: { left: number; top: number }

		try {
			coords = this.view.coordsAtPos(this.view.state.selection.head)
		} catch {
			return
		}

		const dx = target.left - coords.left
		const dy = target.top - coords.top

		if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return

		this.offsetX += dx
		this.offsetY += dy
		this.element.style.transform = `translate(${Math.round(this.offsetX * 10) / 10}px,${Math.round(this.offsetY * 10) / 10}px)`
	}

	// A selection the browser made that the view has not read yet (a key's selectionchange still queued), taken
	// into the session before an edit replaces it.
	private readSelection(view: EditorView): void {
		const moved = unreadSelection(view)

		if (moved !== undefined) view.dispatch(moved)
	}

	// Brings the view to the session's state; `force`: also when that did not change (the view's DOM may
	// differ from its state after a refused change).
	private sync(force = false): void {
		const real = this.editor.state

		if (real === this.real && !force) return

		const gaps = this.gaps
		const state = real === this.real ? this.view.state : this.viewState(real)

		this.real = real
		this.view.updateState(state)

		// Other blocks or rows held: ProseMirror shows them in views of those it no longer holds, whose reading is still
		// of the paragraph they showed.
		const moved = this.gaps.length !== gaps.length || this.gaps.some((gap, k) => gap !== gaps[k])

		if (!moved && !this.readingStale) return

		if (this.editor.layout.final) this.refreshReading(!this.readingStale)
		else this.readingStale = true
	}

	// The view's state for the session's `real`: its document's top-level blocks around the selection's ends,
	// each run of other blocks one gap paragraph of the run's size, and the selection there.
	private viewState(real: EditorState): EditorState {
		const doc = real.doc
		const story = this.editor.story
		const { from, to } = real.selection
		const a = blockIndex(doc, story, from)
		const b = Math.max(a, blockIndex(doc, story, to))

		this.windows = windowAround(this.windows, a, b, doc.childCount, this.windowSize)

		const windowed = windowedState(real, fillSmallGaps(doc, this.windows), story, this.gaps, (_index, table, pos) =>
			mergeWindows(rowsAround(table, pos, [from, to], ROW_MARGIN))
		)

		this.gaps = windowed.gaps

		return windowed.state
	}

	// Keys of a read-only view: what moves the selection; character and word steps through the document's
	// selection (the browser moves no caret in content that is not editable).
	private readOnlyKeyDown(view: EditorView, event: KeyboardEvent): boolean {
		if (this.keyDown(view, event, true)) {
			event.preventDefault()

			return true
		}

		// Some browsers go back in history on Backspace outside editable content.
		if (event.key === "Backspace") {
			event.preventDefault()

			return true
		}

		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false

		const apple = this.options.apple === true
		const selection = view.dom.ownerDocument.getSelection()

		if (selection === null || (apple ? event.ctrlKey : event.metaKey)) return false

		selection.modify(
			event.shiftKey ? "extend" : "move",
			event.key === "ArrowLeft" ? "left" : "right",
			(apple ? event.altKey : event.ctrlKey) ? "word" : "character"
		)

		const moved = unreadSelection(view)

		if (moved !== undefined) view.dispatch(moved)

		event.preventDefault()

		return true
	}

	private keyDown(view: EditorView, event: KeyboardEvent, readOnly = false): boolean {
		if (view.composing || event.isComposing) return false

		const editor = this.editor
		const apple = this.options.apple === true
		const mod = apple ? event.metaKey : event.ctrlKey
		const extend = event.shiftKey
		const state = editor.state

		// In sideways text (a table cell's text direction) the arrows move as the text is drawn.
		if (event.key.startsWith("Arrow") && !mod && !event.altKey && !event.metaKey && !event.ctrlKey) {
			const turn = editor.caretTurn()

			if (turn !== 0) return turnedArrow(editor, event.key, turn, extend)
		}

		switch (event.key) {
			case "ArrowUp":
			case "ArrowDown": {
				if (event.altKey) return false

				const dir = event.key === "ArrowDown" ? 1 : -1

				if (apple && event.metaKey) editor.moveDocumentBoundary(dir, extend)
				else if (!mod) editor.moveVertical(dir, extend)
				else return false

				return true
			}
			case "ArrowLeft":
			case "ArrowRight": {
				const dir = event.key === "ArrowRight" ? 1 : -1

				// Cmd+Arrow, and Ctrl+Arrow as macOS has it: the line's start or end.
				if (apple && (event.metaKey || (event.ctrlKey && !event.altKey))) return editor.moveLineBoundary(dir, extend)
				// Word steps: the browser's.
				if (mod || event.altKey || event.metaKey || event.ctrlKey) return false

				if (!extend) {
					const beside = besideNode(state, dir)

					if (beside !== null) return this.input.run(beside)
				}

				if (state.selection.empty || extend) {
					const head = state.selection.head
					// Right-to-left text: steps on screen, as the arrows show.
					const hit = editor.geometry.visualMove(head, editor.affinity, dir)

					if (hit !== undefined) return editor.moveTo(hit, extend, false)

					// At the edge of a line with right-to-left text: on to the line or paragraph it goes on to there.
					const exit = editor.geometry.visualExit(head, editor.affinity, dir)
					const from = exit?.pos ?? head
					const onward = exit?.dir ?? dir
					// Where a line wraps the input view wraps too, and a browser may only move its caret to the other
					// line's side of the same position: one character, as Word steps. So past what is drawn as nothing, where
					// it would stay a key press for each.
					const nothing = exit === undefined && nothingBeside(editor, head, dir)
					let pos: number | undefined

					if (nothing || (exit?.wraps ?? editor.geometry.wrapsAt(head))) {
						const object = extend ? undefined : objectBeside(editor, from, onward)

						if (object !== undefined) return this.input.run(state.tr.setSelection(object).scrollIntoView())

						pos = stepCharacter(editor, from, onward)
					}

					if (pos === undefined && (nothing || exit?.wraps === false)) pos = nextTextblock(state.doc, from, onward)

					if (pos !== undefined) return editor.moveTo({ pos, affinity: 1, page: -1, line: -1, atom: false }, extend, false)
				}

				return false
			}
			case "Home":
			case "End": {
				const dir = event.key === "End" ? 1 : -1

				return mod ? editor.moveDocumentBoundary(dir, extend) : editor.moveLineBoundary(dir, extend)
			}
			case "PageUp":
			case "PageDown":
				return this.options.pageMove?.(event.key === "PageDown" ? 1 : -1, extend) ?? false
		}

		return this.input.editingKey(event, apple, readOnly, true) ?? this.runKey(docxKeyFor(event, this.keyBindings(), apple), readOnly)
	}

	private keyBindings(): DocxKeyBindings {
		return this.options.keyBindings?.() ?? docxKeyBindings(this.options.apple === true, this.options.desktop === true)
	}

	// A Word key's work; the host's own keys (DocxKeyRun "host") go on to the host.
	private runKey(run: DocxKeyRun | undefined, readOnly: boolean): boolean {
		if (run === undefined || run.kind === "host") return false

		const editor = this.editor

		if (run.kind === "app") {
			switch (run.key) {
				case "goTo":
					if (this.options.onGoTo !== undefined) {
						this.options.onGoTo()

						return true
					}

					this.options.onFind?.(false)

					return this.options.onFind !== undefined
				case "find":
				case "replace":
					this.options.onFind?.(run.key === "replace")

					return this.options.onFind !== undefined
				case "repeat":
					return !readOnly && editor.repeat()
			}
		}

		// Read-only: only what changes nothing (the view: Alt+F9), as the host runs it.
		if (readOnly && isWriteCommand(run.command.type)) return false

		// Undo and redo follow the order across stories; story commands go to the story being edited.
		void editor.execute(run.command)

		return true
	}
}

// An arrow key in sideways text (`turn` 90: top to bottom, lines right to left; 270: bottom to top, lines left to
// right), as Word moves in it: along the text by characters (on into the next or previous paragraph), across it by
// lines.
export function turnedArrow(editor: PagedEditor, key: string, turn: 90 | 270, extend: boolean): boolean {
	const forward = turn === 90 ? "ArrowDown" : "ArrowUp"
	const backward = turn === 90 ? "ArrowUp" : "ArrowDown"

	if (key === forward || key === backward) {
		const dir = key === forward ? 1 : -1
		const selection = editor.state.selection
		const doc = editor.state.doc

		// A selection collapses to its end in the direction of the key.
		if (!extend && !selection.empty) {
			const pos = dir > 0 ? selection.to : selection.from

			return editor.moveTo({ pos, affinity: 1, page: -1, line: -1, atom: false }, false, false)
		}

		const head = selection.head
		const pos = stepCharacter(editor, head, dir) ?? Selection.findFrom(doc.resolve(edgeOf(doc, head, dir)), dir, true)?.head

		if (pos === undefined) return true

		return editor.moveTo({ pos, affinity: 1, page: -1, line: -1, atom: false }, extend, false)
	}

	if (key !== "ArrowLeft" && key !== "ArrowRight") return false

	// The next line lies left of a top to bottom line, right of a bottom to top one.
	const next = turn === 90 ? "ArrowLeft" : "ArrowRight"

	editor.moveVertical(key === next ? 1 : -1, extend)

	return true
}

// Just past the end (dir 1) or before the start (-1) of the textblock holding `pos`.
function edgeOf(doc: Node, pos: number, dir: 1 | -1): number {
	const $pos = doc.resolve(pos)

	return $pos.depth === 0 ? pos : dir > 0 ? $pos.after() : $pos.before()
}

// The caret in the textblock after (dir 1) or before (-1) the one holding `pos`, or undefined when a block selected
// whole (or none) comes next.
function nextTextblock(doc: Node, pos: number, dir: 1 | -1): number | undefined {
	const next = Selection.findFrom(doc.resolve(edgeOf(doc, pos, dir)), dir)

	return next instanceof TextSelection ? next.head : undefined
}

// Whether the inline node `node` at `pos` is drawn as nothing: range markers, Word's bookkeeping marks, a comment's
// reference, a field character unless its field shows its code.
function drawnAsNothing(editor: PagedEditor, node: Node, pos: number): boolean {
	return ZERO_WIDTH_ATOMS.has(node.type) || (node.type === docxSchema.nodes.field_char && editor.geometry.atomText(pos) === "")
}

// The size of the inline node right after (dir 1) or before (-1) `offset` in the textblock starting at `start` when
// it is drawn as nothing, else 0.
function nothingAt(editor: PagedEditor, parent: Node, start: number, offset: number, dir: 1 | -1): number {
	const { node, offset: at } = dir > 0 ? parent.childAfter(offset) : parent.childBefore(offset)

	return node !== null && drawnAsNothing(editor, node, start + at) ? node.nodeSize : 0
}

function nothingBeside(editor: PagedEditor, pos: number, dir: 1 | -1): boolean {
	const $pos = editor.state.doc.resolve(pos)

	return $pos.parent.isTextblock && nothingAt(editor, $pos.parent, $pos.start(), $pos.parentOffset, dir) > 0
}

// The offset past what is drawn as nothing after (dir 1) or before (-1) `$head` in its textblock.
function pastNothing(editor: PagedEditor, $head: ResolvedPos, dir: 1 | -1): number {
	let offset = $head.parentOffset

	for (;;) {
		const size = nothingAt(editor, $head.parent, $head.start(), offset, dir)

		if (size === 0) return offset

		offset += dir * size
	}
}

// The selection of the object (a picture, an equation, a field, a note's reference) next to `head` in its textblock,
// past what is drawn as nothing: an arrow selects it whole, as ProseMirror does where nothing lies between. Tabs,
// breaks, hyphens and symbols are characters, stepped over.
function objectBeside(editor: PagedEditor, head: number, dir: 1 | -1): NodeSelection | undefined {
	const doc = editor.state.doc
	const $head = doc.resolve(head)

	if (!$head.parent.isTextblock) return undefined

	const offset = pastNothing(editor, $head, dir)
	const { node, offset: at } = dir > 0 ? $head.parent.childAfter(offset) : $head.parent.childBefore(offset)

	return node !== null && node.isAtom && !node.isText && !CHARACTERS.has(node.type) && NodeSelection.isSelectable(node)
		? NodeSelection.create(doc, $head.start() + at)
		: undefined
}

// The position one character (a grapheme cluster, an inline atom) after (dir 1) or before (-1) `head` in its
// textblock, past what is drawn as nothing on the way, or undefined when no character is left there.
function stepCharacter(editor: PagedEditor, head: number, dir: 1 | -1): number | undefined {
	const $head = editor.state.doc.resolve(head)
	const parent = $head.parent

	if (!parent.isTextblock) return undefined

	const offset = pastNothing(editor, $head, dir)

	if (dir > 0 ? offset >= parent.content.size : offset <= 0) return undefined

	const from = dir > 0 ? offset : 0
	const text = parent.textBetween(from, dir > 0 ? parent.content.size : offset, undefined, "\ufffc")
	const to = dir > 0 ? nextCluster(text, 0, text.length) : clusterStart(text, text.length - 1, 0)

	return $head.start() + from + to
}
