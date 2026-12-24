import type { DocxEditorSession } from "../../../core/docx/edit/index"
import type { PagedEditor } from "../../../core/docx/paged/index"
import { StoryCounters, markerCopy } from "../../../core/docx/reflow/counters"
import { plainText } from "../edit/clipboard"
import { blockPositions } from "./decorate"

// A story of `editor` whole, as plain text with its list numbers. They are counted from the document, not read from the
// pages (laid out or resting, they may lack them or show those of an earlier edit), so nothing is laid out for it.
export function storyText(editor: PagedEditor, session: DocxEditorSession): string {
	const doc = session.state.doc
	const markers = new Map<number, string>()

	new StoryCounters(editor, session).count(
		session,
		doc,
		0,
		doc.childCount,
		blockPositions(doc, undefined),
		(pos, text, paragraph, suffix) => markers.set(pos, markerCopy(session, paragraph, text, suffix)),
		() => undefined
	)

	return plainText(doc, 0, doc.content.size, pos => markers.get(pos) ?? "", editor.view)
}
