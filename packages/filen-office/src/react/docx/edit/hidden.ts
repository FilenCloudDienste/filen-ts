import type { Node } from "prosemirror-model"
import { Decoration, DecorationSet } from "prosemirror-view"
import type { DocxEditorSession } from "../../../core/docx/edit/index"
import { revisionHidden, type RevisionView } from "../../../core/docx/model/kinds"
import { gapRowCount, isGap } from "./window"

// What the input view holds and the pages leave out: text, rows and cells the revision view hides, and hidden text
// (w:vanish) while formatting marks are not shown. Assistive technology is kept from it by aria-hidden alone: out of
// the layout (display: none) the browser moves the caret out of it, and types into the next paragraph where a
// paragraph shows no other text.

// The tracked changes (RevisionFlag) of the elements that show them.
const REVISIONS = new WeakMap<Element, number>()

function hide(dom: Element, hidden: boolean): void {
	if (hidden === (dom.getAttribute("aria-hidden") === "true")) return

	if (hidden) dom.setAttribute("aria-hidden", "true")
	else dom.removeAttribute("aria-hidden")
}

// `dom` shows content carrying the tracked changes `flags`, read as `view` shows it.
export function readRevision(dom: Element, flags: number, view: RevisionView): void {
	REVISIONS.set(dom, flags)
	hide(dom, revisionHidden(flags, view))
}

// The tracked changes shown in `root`, read as `view` shows them.
export function readRevisions(root: Element, view: RevisionView): void {
	for (const dom of root.querySelectorAll("ins, del, tr, td")) {
		const flags = REVISIONS.get(dom)

		if (flags !== undefined) hide(dom, revisionHidden(flags, view))
	}
}

// Hidden text as decorations, each paragraph's read once while it and the styles stand.
export class HiddenText {
	private formats: DocxEditorSession["formats"] | undefined
	private generation = -1
	private shown = false
	private known = new WeakMap<Node, readonly number[]>()

	// Whether the decorations last made still hold for the session's styles (`shown`: hidden text is shown).
	holds(session: DocxEditorSession, shown: boolean): boolean {
		return this.formats === session.formats && this.generation === session.formats.generation && this.shown === shown
	}

	decorations(session: DocxEditorSession, shown: boolean, doc: Node): DecorationSet {
		if (!this.holds(session, shown)) {
			this.formats = session.formats
			this.generation = session.formats.generation
			this.shown = shown
			this.known = new WeakMap()
		}

		if (shown) return DecorationSet.empty

		const out: Decoration[] = []

		doc.descendants((node, pos) => {
			if (isGap(node) || gapRowCount(node) !== undefined) return false
			if (!node.isTextblock) return true

			const ranges = this.ranges(session, node)

			for (let k = 0; k + 1 < ranges.length; k += 2)
				out.push(Decoration.inline(pos + 1 + (ranges[k] ?? 0), pos + 1 + (ranges[k + 1] ?? 0), { "aria-hidden": "true" }))

			return false
		})

		return out.length === 0 ? DecorationSet.empty : DecorationSet.create(doc, out)
	}

	// The hidden runs of `paragraph`: [from, to) offsets into its content.
	private ranges(session: DocxEditorSession, paragraph: Node): readonly number[] {
		const known = this.known.get(paragraph)

		if (known !== undefined) return known

		const formats = session.formats
		const format = formats.paragraph(paragraph)
		const out: number[] = []

		paragraph.forEach((child, offset) => {
			const run = formats.resolvedRun(format, child.marks)

			if (!run.vanish && !run.specVanish) return

			if (out[out.length - 1] === offset) out[out.length - 1] = offset + child.nodeSize
			else out.push(offset, offset + child.nodeSize)
		})
		this.known.set(paragraph, out)

		return out
	}
}
