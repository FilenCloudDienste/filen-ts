import { TextSelection } from "prosemirror-state"
import { docxComments, type PagedEditor } from "@filen/office/core/docx/paged"

// How to select the body text a new comment is composed for again, by editor.
const HELD = new WeakMap<PagedEditor, () => void>()

// Holds the text a comment made now would be on (the selection's, or the word at the caret) until released: the caret
// may go anywhere and the document may change before the comment is posted.
export function holdCommentAnchor(editor: PagedEditor): () => void {
	const session = editor.body.session
	const comments = docxComments(editor)
	const { selection } = session.state
	let { from, to } = comments.newAnchor() ?? selection
	const stop = session.onApplied(transactions => {
		for (const transaction of transactions) {
			if (transaction.docChanged) {
				// Text typed at either end is not part of it. With none (or all of it deleted): where it was.
				from = transaction.mapping.map(from, from === to ? -1 : 1)
				to = Math.max(from, transaction.mapping.map(to, -1))
			}
		}
	})
	const select = (): void => {
		const now = comments.newAnchor()

		if (now?.from !== from || now.to !== to) {
			const { doc, tr } = session.state

			// A caret at a word's end takes that word.
			session.dispatch(tr.setSelection(TextSelection.between(doc.resolve(selection.empty ? to : from), doc.resolve(to))))
		}
	}

	HELD.set(editor, select)

	return () => {
		stop()

		if (HELD.get(editor) === select) {
			HELD.delete(editor)
		}
	}
}

// Selects the held text again, leaving a header, footer or note (comments are the body's only). False when no comment
// can be added now.
export function restoreCommentAnchor(editor: PagedEditor): boolean {
	const select = HELD.get(editor)

	if (select !== undefined) {
		editor.exitStory()
		select()
	}

	return editor.canExecute("comment.add")
}
