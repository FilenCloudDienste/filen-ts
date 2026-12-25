import { equationView } from "../../../core/docx/layout/objects"
import { modelAuthors, type RevisionMarks } from "../../../core/docx/layout/styles"
import type { RevisionView } from "../../../core/docx/model/kinds"
import type { PagedEditor } from "../../../core/docx/paged/index"
import type { OmmlRevisionView } from "../../../core/math/index"

const SHOWN = new WeakMap<PagedEditor, { readonly view: RevisionView; readonly marks: RevisionMarks; readonly value: OmmlRevisionView }>()

// How the editing views' equations show their tracked changes now: per revision view and the changes it marks, each
// author in the colour the pages and the balloons give them (one numbering of the document's reviewers for every
// surface, session-new ones appended). The same object until one of them changes (equationTree keeps trees by it).
export function equationViewOf(editor: PagedEditor): OmmlRevisionView {
	const view = editor.view
	const marks = editor.revisionMarks
	const shown = SHOWN.get(editor)

	if (shown?.view === view && shown.marks === marks) return shown.value

	const value = { ...equationView(view, marks), author: modelAuthors(editor.edits.model).index }

	SHOWN.set(editor, { view, marks, value })

	return value
}
