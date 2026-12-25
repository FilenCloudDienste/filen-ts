import type { Mark, Slice } from "prosemirror-model"
import { Plugin, type EditorState, type Transaction } from "prosemirror-state"
import type { DirectEditorProps, EditorView } from "prosemirror-view"
import { editsLimited, type DocxEditorSession } from "../../../core/docx/edit/index"
import { protectionViolation } from "../../../core/docx/edit/protection"
import { joinBackward, joinForward, lineBreak, selectAll, splitParagraph, type PagedEditor } from "../../../core/docx/paged/index"
import { marksBesideLink } from "../../../core/docx/edit/linkLook"
import { docxNotes } from "../../../core/docx/stories/notes"
import { deletesBreakAtCaret } from "../../../core/docx/stories/sections"
import { isSelectAllKey } from "../../shared/selectAllKey"
import {
	clipboardParser,
	clipboardSerializer,
	copiedParagraphs,
	PasteContext,
	pasteTransaction,
	plainSlice,
	unwrapped,
	safeClipboardHtml,
	shownSlice,
	writeClipboardEvent,
	type ClipboardMemory,
	type PastedContent
} from "./clipboard"
import {
	autoLinked,
	caretPastMarkers,
	composedFormatting,
	deleteBeforeComposition,
	deleteSelectionKey,
	focusedOutside,
	inputTransaction,
	selectionFormatting,
	spaceEndsAddress,
	spaceTransaction
} from "./input"
import { compositionFrom, deletesBreakBefore, readComposition, sessionTransaction, tabKey } from "./window"

// The input pipeline the editing views share (the paged editor's input sink, a story of the reflowed view): a
// view's transactions applied to its story's session, commands run, beforeinput (undo, redo, edits across runs),
// IME composition, the clipboard with its cut memory, and the editing keys. Each view keeps what differs (which
// session, how the view follows it, what it does around a transaction) in its StoryInputHost.

export interface StoryInputHost {
	readonly editor: PagedEditor
	// The last copy or cut of the editor's views.
	readonly clipboard: ClipboardMemory
	// The session the view edits (the paged editor's: the story being edited).
	session(): DocxEditorSession
	view(): EditorView
	readOnly(): boolean
	// Brings the view to the session's state; `force`: also when that did not change.
	sync(force: boolean): void
	// A selection the browser made that the view has not read yet, taken into the session.
	readSelection(): void
	// The session is about to take `tr` (not refused).
	beforeDispatch?(tr: Transaction): void
	// The session took `tr`, before the view follows.
	afterDispatch?(tr: Transaction, fromView: boolean): void
	// Text typed through beforeinput was applied.
	afterTyping?(): void
	// A composition ended (after its text got its formatting).
	afterComposition?(): void
	// Escape that the format painter does not take; false leaves it to the host.
	escape(): boolean
}

// The plugins a view of a session's state holds: the session's own act on its state; what stateless ones do in a
// view (paste, drop) acts there. A stateful plugin's props read its state from the view's, which has none.
export function viewPlugins(state: EditorState): Plugin[] {
	return state.plugins.flatMap(plugin =>
		plugin.spec.props === undefined || plugin.spec.state !== undefined ? [] : [new Plugin({ props: plugin.spec.props })]
	)
}

// The editing area's attributes for assistive technology and the browser: a multi-line text box, spellcheck off
// (the app's is drawn as marks), not translated.
export function textboxAttributes(label: string, describedBy: string | undefined, readOnly: boolean): Record<string, string> {
	return {
		role: "textbox",
		"aria-multiline": "true",
		"aria-label": label,
		...(describedBy === undefined ? {} : { "aria-describedby": describedBy }),
		spellcheck: "false",
		translate: "no",
		// Read-only it is not editable, and focused all the same (selection, copy, the keys that change nothing).
		...(readOnly ? { "aria-readonly": "true", inputmode: "none", tabindex: "0" } : {})
	}
}

// Focuses a story's view, its selection shown and copied. ProseMirror syncs a read-only view's selection only once
// the document's selection is inside it.
export function focusView(view: EditorView): void {
	const dom = view.dom

	dom.focus({ preventScroll: true })

	if (!view.editable) {
		const selection = dom.ownerDocument.getSelection()

		if (selection !== null && !dom.contains(selection.anchorNode)) selection.collapse(dom, 0)
	}

	view.focus()
}

export class StoryInput {
	private readonly host: StoryInputHost
	private compositionStart = -1
	// The text being composed (the last compositionupdate's).
	private compositionText = ""
	// What text composed over a selection takes (selectionFormatting), until the composition ends.
	private composeFormatting: readonly Mark[] | undefined = undefined
	private dispatching = false
	// Shift is down and the last key pressed is not Insert: a paste now is a paste as plain text (Ctrl+Shift+V),
	// as ProseMirror tells it (Shift+Insert pastes as usual).
	private plainPaste = false
	// The paste of HTML being read (from transformPastedHTML to transformPasted).
	private pasting: PasteContext | undefined = undefined

	constructor(host: StoryInputHost) {
		this.host = host
	}

	// The session is taking a transaction from here.
	get applying(): boolean {
		return this.dispatching
	}

	// The view's clipboard: the editor's serializers and parsers (HTML read with what the document allows at the
	// selection: tables, lists, headings, links, formatting), a paste of the last copy or cut taken whole; a copy
	// written without the open nodes that hold all of it (unwrapped).
	clipboardProps(text: () => string): Partial<DirectEditorProps> {
		return {
			transformCopied: slice => unwrapped(slice),
			clipboardSerializer: clipboardSerializer(copiedParagraphs(() => this.host.session())),
			clipboardParser: clipboardParser(() => this.pasting),
			transformPastedHTML: html => {
				const pasting = new PasteContext(this.host.session())

				this.pasting = pasting

				return safeClipboardHtml(html, pasting.rich)
			},
			transformPasted: slice => {
				const pasting = this.pasting

				this.pasting = undefined

				return pasting === undefined ? slice : pasting.linked(slice)
			},
			clipboardTextSerializer: text,
			clipboardTextParser: (pasted, $context) => plainSlice(pasted, $context, marksBesideLink(this.host.session().context, $context)),
			handlePaste: (view, event, slice) => {
				const data = event.clipboardData

				// A paste as plain text is the text alone, never the last copy whole.
				if (
					data !== null &&
					!this.plainPaste &&
					this.pasteCopied({ html: data.getData("text/html"), text: data.getData("text/plain") })
				)
					return true

				return this.pasteSlice(view, slice)
			}
		}
	}

	// Pastes a parsed slice as pasteTransaction makes it; false when ProseMirror pastes it as it is. A paste the
	// session refuses is not tried again as ProseMirror would (the refusal is reported once).
	private pasteSlice(view: EditorView, slice: Slice): boolean {
		const tr = pasteTransaction(view.state.tr, slice, editsLimited(this.host.session().context))

		if (tr === null) return false

		view.dispatch(tr.scrollIntoView().setMeta("paste", true).setMeta("uiEvent", "paste"))

		return true
	}

	// A key event of the view (keydown, keyup), before anything else takes it: what a paste then is.
	keyEvent(event: KeyboardEvent): void {
		if (event.type === "keyup") {
			if (event.key === "Shift") this.plainPaste = false
		} else {
			this.plainPaste = (event.key === "Shift" || event.shiftKey) && event.key !== "Insert"
		}
	}

	// A transaction of the view: applied to the session's state (positions are the same), and the view brought
	// to the result (whatever the browser changed that the session did not take is put back).
	dispatch(viewTr: Transaction): void {
		const host = this.host
		const session = host.session()
		const tr = viewTr.docChanged && host.readOnly() ? undefined : sessionTransaction(viewTr, host.view().state.doc, session.state)

		if (tr === undefined) {
			host.sync(true)

			return
		}

		this.apply(tr, true)
	}

	// Applies a transaction on the session's state; `fromView`: it came from the view, which is brought up to
	// date even when the session refused it.
	apply(tr: Transaction, fromView = false): void {
		const host = this.host

		if (tr.docChanged && host.readOnly()) {
			host.sync(fromView)

			return
		}

		if (this.compositionStart >= 0 && tr.docChanged) this.compositionStart = tr.mapping.map(this.compositionStart, -1)

		const event: unknown = tr.getMeta("uiEvent")

		// A pasted reference to a note that stays referenced elsewhere refers to a copy of it; a paste whose note
		// cannot be copied whole is refused.
		if ((event === "paste" || event === "drop") && !docxNotes(host.editor).pasted(tr)) {
			host.sync(fromView)

			return
		}

		host.beforeDispatch?.(tr)

		const session = host.session()

		this.dispatching = true

		try {
			session.dispatch(tr)
		} finally {
			this.dispatching = false
		}

		host.afterDispatch?.(tr, fromView)
		host.sync(fromView)

		if (host.view().composing && this.compositionStart >= 0) {
			const state = host.session().state
			const from = compositionFrom(state.doc, state.selection.head, this.compositionStart, this.compositionText)

			this.compositionStart = from
			host.editor.setComposition({
				from,
				to: this.compositionText.length > 0 ? from + this.compositionText.length : Math.max(from, state.selection.head)
			})
		}
	}

	// A command's transaction on the session's state.
	run(tr: Transaction | null | false): boolean {
		if (tr === null) return false
		if (tr !== false) this.apply(tr)

		return true
	}

	// After Enter split the paragraph at the caret of `before` (the state it was pressed in), when `split`:
	// AutoCorrect of the word it ended (a line break is typing the session corrects itself). `done`, what the key
	// returned.
	private autoCorrected(before: EditorState, split: boolean, done: boolean): boolean {
		const session = this.host.session()
		const caret = before.selection

		if (split && caret.empty && session.state.doc !== before.doc && session.state.selection.from > caret.from) {
			const tr = session.autoCorrection(caret.from)

			if (tr !== null) this.run(tr)
		}

		return done
	}

	// beforeinput: undo and redo from outside the keyboard (Edit menu, shake, a soft keyboard's key), in the
	// editor's order across stories; nothing for a key pressed outside the view; typing over a selection and word
	// or line deletions as transactions.
	beforeInput(view: EditorView, event: InputEvent): boolean {
		if (this.historyInput(event)) return true

		if (focusedOutside(view, event)) {
			event.preventDefault()

			return true
		}

		return this.editInput(view, event)
	}

	// Composed over a selection: the selection goes first, as a transaction.
	compositionStarted(view: EditorView): void {
		const host = this.host

		if (!host.readOnly()) {
			host.readSelection()

			const session = host.session()

			this.composeFormatting = selectionFormatting(session.state) ?? session.typingMarks(session.state)
			this.run(deleteBeforeComposition(session.state))
		}

		this.compositionStart = view.state.selection.from
		this.compositionText = ""
	}

	compositionUpdated(event: CompositionEvent): void {
		this.compositionText = event.data
	}

	compositionEnded(view: EditorView, event: CompositionEvent): void {
		readComposition(view)
		this.formatComposed(typeof event.data === "string" ? event.data : this.compositionText)
		this.compositionStart = -1
		this.compositionText = ""
		this.host.editor.setComposition(undefined)
		this.host.afterComposition?.()
	}

	// The selection as a copy writes it (the same HTML and text as a copy event), or undefined when it is empty;
	// remembered as the last copy (pasted back while the clipboard holds it, it goes in whole).
	clipboardContent(): { readonly html: string; readonly text: string } | undefined {
		return this.serialized(true)
	}

	// The selection as a copy writes it, without remembering it (a drag); `remember`: as the last copy.
	serialized(remember = false): { readonly html: string; readonly text: string } | undefined {
		const host = this.host
		const session = host.session()
		const state = session.state

		if (state.selection.empty) return undefined

		const slice = shownSlice(state.selection.content(), host.editor.view)
		const { dom, text } = host.view().serializeForClipboard(slice)

		if (remember) host.clipboard.remember(session, slice, text, dom)

		return { html: dom.innerHTML, text }
	}

	// A copy or cut writes the session's selection, as ProseMirror's own would write the view's.
	copyEvent(event: ClipboardEvent, cut: boolean): boolean {
		const host = this.host
		const content = event.clipboardData === null ? undefined : this.clipboardContent()

		if (!writeClipboardEvent(event, content) || content === undefined) return false

		if (cut && !host.readOnly()) this.cutSelection(() => content.text)

		return true
	}

	// Deletes the selection (the second half of an app's Cut); false when read-only or nothing is selected.
	deleteSelection(): boolean {
		const host = this.host

		if (host.readOnly() || host.session().state.selection.empty) return false

		this.cutSelection(slice => host.view().serializeForClipboard(slice).text)

		return true
	}

	// Deletes the selection as a cut (a tracked one starts a move), kept for a paste; `text`: what the cut writes
	// as text.
	private cutSelection(text: (slice: Slice) => string): void {
		const session = this.host.session()

		this.host.clipboard.cutting(session, text)
		this.apply(session.state.tr.deleteSelection().scrollIntoView().setMeta("uiEvent", "cut"))
	}

	// Pastes what an app read from the system clipboard, through the same parsers as a paste event: the last
	// copy or cut whole while the clipboard holds it, other HTML with its structure and formatting (parsed in an
	// inert document; nothing it references loads), text as typed (and the text alone with `textOnly`).
	// False when read-only or there is nothing to paste.
	paste(content: PastedContent): boolean {
		if (this.host.readOnly()) return false

		const view = this.host.view()

		if (content.textOnly === true) return content.text !== undefined && content.text.length > 0 && view.pasteText(content.text)
		if (this.pasteCopied(content)) return true
		if (content.html !== undefined && content.html.length > 0) return view.pasteHTML(content.html)
		if (content.text !== undefined && content.text.length > 0) return view.pasteText(content.text)

		return false
	}

	// Pastes the last copy or cut whole (ClipboardMemory.take); false for anything else. A drawing that cannot go in
	// is reported as an edit the session refuses.
	pasteCopied(content: PastedContent): boolean {
		const host = this.host

		if (host.readOnly()) return false

		const session = host.session()
		const taken = host.clipboard.take(host.editor, session, content)

		if (taken === undefined) return false

		const before = session.state.doc

		if (taken.tr !== undefined) this.run(taken.tr)
		// The session refuses this transaction, as any that sets the document's own attributes: its refusal listeners
		// hear of what was left out. (Those of a paste refused whole have heard.)
		if (taken.leftOut && (taken.tr === undefined || session.state.doc !== before))
			session.dispatch(session.state.tr.setDocAttribute("end", session.state.doc.attrs["end"]))

		return true
	}

	selectAll(): boolean {
		const view = this.host.view()

		// Reached by Tab, a read-only view has focus and not yet the document's selection.
		if (!view.editable && view.hasFocus()) focusView(view)

		return this.run(selectAll(this.host.session().state))
	}

	// The editing keys both views take alike: Enter, Tab, Backspace, Delete, Escape and Mod+A. `sectionBreaks`:
	// Backspace and Delete at a section break delete it (the body's views). Undefined for any other key (and
	// Mod+Enter, the page break's shortcut).
	editingKey(event: KeyboardEvent, apple: boolean, readOnly: boolean, sectionBreaks: boolean): boolean | undefined {
		const host = this.host
		const editor = host.editor
		const session = host.session()
		const mod = apple ? event.metaKey : event.ctrlKey
		const extend = event.shiftKey
		const state = session.state

		switch (event.key) {
			case "Enter":
				if (event.altKey || readOnly) return false
				// Mod+Enter: the page break's shortcut.
				if (mod) break

				return this.autoCorrected(
					state,
					!extend,
					autoLinked(
						session,
						() => this.run(extend ? lineBreak(state, session.formats) : splitParagraph(state, session.formats)),
						tr => this.run(tr)
					)
				)
			case "Tab":
				return (
					!readOnly &&
					autoLinked(
						session,
						() => tabKey(editor, session, event, apple, tr => this.run(tr)),
						tr => this.run(tr)
					)
				)
			// At a paragraph's edge any deletion (a character, a word, to the line's start) joins paragraphs.
			case "Backspace":
				if (readOnly) return false

				this.passMarkers(-1)

				// After a section break: the break goes (the sections merge), as Word deletes it.
				if (sectionBreaks && deletesBreakBefore(editor)) return true

				return this.run(deleteSelectionKey(session.state) ?? joinBackward(session.state, session.formats))
			case "Delete":
				// Shift+Delete cuts.
				if (readOnly || extend) return false

				this.passMarkers(1)

				// Before a section break: the break goes (the sections merge), as Word deletes it.
				if (sectionBreaks && deletesBreakAtCaret(editor)) {
					void editor.execute({ type: "section.deleteBreak" })

					return true
				}

				return this.run(deleteSelectionKey(session.state) ?? joinForward(session.state, session.formats))
			case "Escape":
				// The format painter goes first.
				if (editor.painter !== undefined) {
					editor.setPainter(undefined)

					return true
				}

				return host.escape()
		}

		if (mod && isSelectAllKey(event)) return this.selectAll()

		return undefined
	}

	// Backspace and Delete (`dir`) act past the markers beside the caret, unless the document's protection refuses
	// typing there: the caret stays in the range or control it is in.
	private passMarkers(dir: 1 | -1): void {
		this.host.readSelection()

		const session = this.host.session()
		const tr = caretPastMarkers(session.state, dir)

		if (tr === null || protectionViolation(session.state.tr.insertText(" ", tr.selection.from), session) !== undefined) return

		this.run(tr)
	}

	// beforeinput historyUndo / historyRedo: the editor undoes or redoes in its order across stories (the
	// browser's own never runs).
	private historyInput(event: InputEvent): boolean {
		const type = event.inputType === "historyUndo" ? "history.undo" : event.inputType === "historyRedo" ? "history.redo" : undefined

		if (type === undefined) return false

		event.preventDefault()

		if (!this.host.readOnly()) void this.host.editor.execute({ type })

		return true
	}

	// A composition that started over a selection ends: its text gets the formatting it takes, wherever the
	// browser composed it (it composes into the run its selection ended in).
	private formatComposed(text: string): void {
		const formatting = this.composeFormatting

		this.composeFormatting = undefined

		if (formatting === undefined || this.compositionStart < 0 || this.host.readOnly()) return

		const state = this.host.session().state
		const from = compositionFrom(state.doc, state.selection.head, this.compositionStart, text)

		this.run(composedFormatting(state, from, text, formatting))
	}

	// beforeinput that would edit the DOM across runs (see inputTransaction): made on the session's state.
	private editInput(view: EditorView, event: InputEvent): boolean {
		const host = this.host

		if (host.readOnly() || !event.cancelable) return false

		host.readSelection()

		const session = host.session()
		const tr = inputTransaction(view, session.state, event, state => session.typingMarks(state), session.formats)
		const linking = spaceEndsAddress(view, session, event)
		const typed = tr ?? (linking ? spaceTransaction(session) : undefined)

		if (typed === undefined) return false

		event.preventDefault()

		if (!linking) this.run(typed)
		else
			autoLinked(
				session,
				() => this.run(typed),
				link => this.run(link)
			)

		host.afterTyping?.()

		return true
	}
}
