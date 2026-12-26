import { escapeText } from "../../xml/index"
import { Item, type StoryPart } from "../model/index"
import { textElement, type Names, type Out } from "./markup"
import type { StoryWriting } from "./story"

// The source items of a field written as their bytes, by the field writer (write/atoms/fields.ts) and the form
// field writer (write/sdt.ts).

const DELETED_KINDS: ReadonlySet<number> = new Set([Item.DeletedText, Item.DeletedInstrText])

// The w:rPr markup of a run of a field written with its formatting: source run `run` (NO_SOURCE for a new one),
// `fresh` when a new run takes its properties (its own tracked change is not the new run's, unless the run `stands` for it:
// that change then under an id of its own).
export type Restyle = (run: number, fresh: boolean, stands?: boolean) => string

export function instructionElement(names: Names, instruction: string, removed: boolean): string {
	const local = names.el(removed ? "delInstrText" : "instrText")

	return `<${local} xml:space="preserve">${escapeText(instruction)}</${local}>`
}

// Whether a tracked change inside `container` (a field's) deletes source item `item`.
function deletedWithin(part: StoryPart, item: number, container: number): boolean {
	for (let at = part.parent(item); at > container; at = part.parent(at))
		if (part.kinds[at] === Item.Deletion || part.kinds[at] === Item.MoveFrom) return true

	return false
}

// Source items `first` to `last` (siblings, of `container`) as their bytes from byte `from` up to byte `to`, their
// text and field codes as deleted text (w:delText, w:delInstrText) where the field is deleted (`removed`) or a
// tracked change inside it deletes them, else as text (a deletion of the field rejected). An item starting before
// `from` is only copied from there on.
export function copyItems(
	w: StoryWriting,
	out: Out,
	first: number,
	last: number,
	to: number,
	container: number,
	removed: boolean,
	restyle?: Restyle,
	from = w.part.start(first)
): void {
	const part = w.part
	const document = part.document
	let at = from

	for (let item = first; item < part.end(last) && part.start(item) < to; item++) {
		if (part.start(item) < from) continue

		const kind = part.kinds[item] ?? 0
		const code = kind === Item.InstrText || kind === Item.DeletedInstrText

		// A run of the field given its new properties in place of its w:rPr.
		if (restyle !== undefined && kind === Item.Run && !document.isSelfClosing(part.node(item))) {
			const rPr = part.runs.rPr[part.aux[item] ?? -1] ?? -1
			const openEnd = document.openEnd(part.node(item))

			w.copySource(out, at, openEnd, false)
			out.text(restyle(item, false))
			at = rPr >= 0 ? document.end(rPr) : openEnd

			continue
		}

		if (!code && kind !== Item.Text && kind !== Item.DeletedText) continue

		const gone = removed || deletedWithin(part, item, container)

		if (gone === DELETED_KINDS.has(kind)) continue

		w.copySource(out, at, part.start(item), false)
		out.text(code ? instructionElement(w.names, part.text(item), gone) : textElement(w.names, part.text(item), gone))
		at = part.byteEnd(item)
	}

	w.copySource(out, at, to, false)
}
