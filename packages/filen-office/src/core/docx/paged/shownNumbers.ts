import type { Node } from "prosemirror-model"
import { symbolTable, symbolToUnicode } from "../../fonts/index"
import { MAX_NOTE_MARK } from "../edit/commands/notes"
import { docxSchema } from "../edit/schema"
import { markVanishes } from "../layout/content"
import { StoryCounters } from "../reflow/counters"
import { isDeleted } from "../review/track"
import type { PagedEditor } from "./editor"

const nodes = docxSchema.nodes

const CUSTOM_MARK = new RegExp(`^[^\\s\\p{Co}]{1,${String(MAX_NOTE_MARK)}}`, "u")

// What the view numbers the body's lists and notes with.
export interface ShownNumbers {
	// The list marker of the paragraph at `pos`, "" for none.
	marker(pos: number): string
	// The mark of the note reference at `pos`: its number, or its custom mark ("*" where that is none a list can show).
	// Undefined for one not shown (hidden text).
	note(pos: number): string | undefined
}

// The custom mark of a note reference, child `index` of `parent`: the text or symbol after it.
function customMark(parent: Node, index: number): string {
	for (let k = index + 1; k < parent.childCount; k++) {
		const child = parent.child(k)

		if (child.type === nodes.marker || isDeleted(child)) continue

		let text = child.text ?? ""

		if (child.type === nodes.symbol) {
			const char = child.attrs["char"] as number
			const table = symbolTable((child.attrs["font"] as string | null) ?? "")
			const code = (table === undefined ? 0 : symbolToUnicode(table, char)) || char

			text = code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
		}

		return CUSTOM_MARK.exec(text)?.[0] ?? "*"
	}

	return "*"
}

// The numbers as the pages draw them while those are up to date (they alone know the ones restarting on each page), else
// as counted from the document: pages behind it (suspended, or laid out in the background) hold other text at a position.
export function shownNumbers(editor: PagedEditor): ShownNumbers {
	const { session, geometry } = editor.body
	const doc = session.state.doc
	const formats = session.formats
	const drawn = editor.settled && !editor.suspended
	const starts: number[] = []
	const markers = new Map<number, string>()
	const notes = new Map<number, string>()

	doc.forEach((_block, offset) => starts.push(offset))
	new StoryCounters(editor, session).count(
		session,
		doc,
		0,
		doc.childCount,
		index => starts[index] ?? 0,
		(pos, text) => markers.set(pos - 1, text),
		(pos, text) => notes.set(pos, text)
	)

	return {
		marker: pos => (drawn ? geometry.markerText(pos + 1) : (markers.get(pos) ?? "")),
		note: pos => {
			const $pos = doc.resolve(pos)
			const node = $pos.nodeAfter

			if (node?.type !== nodes.note_ref) return undefined

			if (node.attrs["custom"] === true) {
				const run = formats.resolvedRun(formats.paragraph($pos.parent), node.marks)

				return markVanishes(run, editor.formattingMarks) ? undefined : customMark($pos.parent, $pos.index())
			}

			const counted = notes.get(pos)

			return counted === undefined || !drawn ? counted : geometry.atomText(pos) || counted
		}
	}
}
