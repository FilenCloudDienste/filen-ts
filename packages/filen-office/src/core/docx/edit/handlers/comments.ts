import { commentShown } from "../../layout/styles"
import { COMMENT_UNITS, docxComments, type DocxCommentThread } from "../../review/comments"
import type { DocumentCommandContext, DocumentHandlers, FeatureHandlers } from "../registry"

// Comments: add, reply, edit, resolve, reopen, delete and step through them (document commands: they touch the
// story being edited, the story a comment is anchored in and the comment's own story). What records an author
// refuses without one (the app asks for the name first).

const store = (context: DocumentCommandContext) => docxComments(context.editor)
const writable = (context: DocumentCommandContext): boolean => !context.editor.body.session.readOnly
const anyComment = (context: DocumentCommandContext): boolean => store(context).any()
const onComment = (context: DocumentCommandContext): boolean => writable(context) && anyComment(context)
// Steps through the threads Show Markup shows only: a hidden one has no balloon or highlight to land on.
const shown = (context: DocumentCommandContext): ((thread: DocxCommentThread) => boolean) => {
	const marks = context.editor.revisionMarks

	return thread => commentShown(marks, thread.comment.author)
}
const step = (context: DocumentCommandContext, forward: boolean): boolean => store(context).step(forward, shown(context))
// Whether a shown thread exists: the threads are read only while reviewers are hidden.
const anyShown = (context: DocumentCommandContext): boolean => {
	const marks = context.editor.revisionMarks

	if (marks.comments === false || !anyComment(context)) return false
	if (marks.hiddenAuthors.size === 0) return true

	return store(context).threads().some(shown(context))
}

const document: DocumentHandlers = {
	"comment.add": {
		enabled: context => store(context).canAdd(),
		run: (context, command) => store(context).add(command.text)
	},
	"comment.reply": {
		enabled: onComment,
		run: (context, command) => store(context).reply(command.id, command.text)
	},
	"comment.edit": {
		enabled: onComment,
		run: (context, command) => store(context).edit(command.id, command.text)
	},
	"comment.resolve": {
		enabled: onComment,
		run: (context, command) => store(context).resolve(command.id, true)
	},
	"comment.reopen": {
		enabled: onComment,
		run: (context, command) => store(context).resolve(command.id, false)
	},
	"comment.delete": {
		enabled: onComment,
		run: (context, command) => store(context).remove(command.id)
	},
	"comment.next": {
		enabled: anyShown,
		run: context => step(context, true)
	},
	"comment.prev": {
		enabled: anyShown,
		run: context => step(context, false)
	}
}

export const COMMENT_HANDLERS: FeatureHandlers = { document, units: COMMENT_UNITS }
