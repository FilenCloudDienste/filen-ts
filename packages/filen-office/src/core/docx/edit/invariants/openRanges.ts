import { Plugin, PluginKey, type Selection } from "prosemirror-state"
import { sessionOfDoc } from "../../forms/sessions"
import { intoOpenRange } from "../protection"

// A selection put before an open range's marker, by a view's own caret as well (the Mobile view, arrow keys), goes on
// into the range (protection.ts intoOpenRange): what is typed there, or a command, is then the range's.
export function openRangePlugin(): Plugin {
	return new Plugin({
		key: new PluginKey("docxOpenRanges"),
		appendTransaction: (transactions, old, state) => {
			if (state.doc !== old.doc || state.selection.eq(old.selection)) return null

			const session = sessionOfDoc(state.doc)

			if (session === undefined) return null

			const selection = intoOpenRange(session, state.doc, state.selection)

			if (selection === state.selection) return null
			// Stepping back out of the range by the keyboard: into it again, the caret could never leave.
			if (stepsBack(old.selection, state.selection, selection) && !transactions.some(tr => tr.getMeta("pointer") === true))
				return null

			return state.tr.setSelection(selection)
		}
	})
}

// Whether only the head moved from `old`, which started where `inside` does, to `next`.
function stepsBack(old: Selection, next: Selection, inside: Selection): boolean {
	return old.from === inside.from && (next.empty ? old.empty : next.anchor === old.anchor)
}
