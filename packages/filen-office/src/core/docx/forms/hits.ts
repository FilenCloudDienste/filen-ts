import type { Node } from "prosemirror-model"
import { Selection } from "prosemirror-state"
import { mayHoldControls, mayHoldFields } from "../edit/invariants/forms"
import { docxSchema } from "../edit/schema"
import type { PagedEditor } from "../paged/editor"
import type { ObjectHit, ObjectHitProvider } from "../paged/objects"
import type { StoryPart } from "../model/index"
import { blockControlAround, controlKey, inlineControlAround, legacyFieldOf, type ControlAround, type ControlInfo } from "./controls"

// Content controls under a page point: a press on a checkbox's glyph toggles it (control.check), on a list or
// date control opens its picker (control.choose, control.date); the same for legacy form fields. `part` names
// which: "checkbox", "list" or "date". Only the press's own text is looked at.

function partOf(info: ControlInfo): string | undefined {
	if (info.checkbox !== null) return "checkbox"
	if (info.type === "dropDownList" || info.type === "comboBox") return "list"
	if (info.date !== null) return "date"

	return undefined
}

// A press on control `around`, the caret going to `caret`; undefined for a control a press does nothing to. A control
// around paragraphs is at its first place for text.
export function controlPress(
	part: StoryPart,
	doc: Node,
	around: ControlAround,
	caret: number
): Pick<ObjectHit, "pos" | "end" | "part"> | undefined {
	const name = partOf(around.info)

	if (name === undefined) return undefined

	if (around.kind === "block") {
		const first = Selection.findFrom(doc.resolve(around.from), 1, true)

		return first === null || first.from > around.to ? undefined : { pos: first.from, part: name }
	}

	// A command replacing the content moves a caret in it to its end.
	const kept = [caret, around.to].every(pos => {
		const at = inlineControlAround(part, doc, pos, pos)

		return at?.from === around.from && controlKey(at.holder) === controlKey(around.holder)
	})

	return kept ? { pos: around.from, part: name } : { pos: around.from, end: around.to, part: name }
}

function inside(editor: PagedEditor, from: number, to: number, page: number, x: number, y: number): ObjectHit["box"] | undefined {
	for (const rect of editor.rangeRects(from, to, page)) {
		if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height)
			return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
	}

	return undefined
}

const CONTROLS: ObjectHitProvider = {
	kind: "control",
	hit(editor, page, x, y) {
		const session = editor.session
		const part = session.story.part

		if (!mayHoldControls(session) && !mayHoldFields(session)) return undefined

		const hit = editor.hitTest(page, x, y)

		if (hit === undefined) return undefined

		const doc = session.state.doc
		const pos = Math.max(0, Math.min(hit.pos, doc.content.size))
		const $pos = doc.resolve(pos)
		const story = editor.activeStory
		let touching = false

		if (mayHoldControls(session)) {
			// The innermost control on each side of the position, the inner one first: the caret is at the edge of both.
			const sides = [inlineControlAround(part, doc, pos, pos + 1), pos > 0 ? inlineControlAround(part, doc, pos - 1, pos) : undefined]
				.filter(around => around !== undefined)
				.sort((a, b) => a.to - a.from - (b.to - b.from))

			touching = sides.length > 0

			for (const around of sides) {
				const box = inside(editor, around.from, around.to, page, x, y)

				if (box === undefined) continue

				const press = controlPress(part, doc, around, pos)

				if (press !== undefined) return { kind: "control", story, box, ...press }

				break
			}

			// Form commands act on an inline control before the block one around it.
			const block = touching || !$pos.parent.inlineContent ? undefined : blockControlAround(part, doc, pos, pos)
			const press = block === undefined ? undefined : controlPress(part, doc, block, pos)
			const box = press === undefined ? undefined : inside(editor, $pos.start(), $pos.end(), page, x, y)

			if (press !== undefined && box !== undefined) return { kind: "control", story, box, ...press }
		}

		// Whether a caret there is taken for another control or field: the first one touching it.
		let other = touching

		for (const [node, at] of [
			[$pos.nodeAfter, pos],
			[$pos.nodeBefore, pos - ($pos.nodeBefore?.nodeSize ?? 0)]
		] as const) {
			if (node === null || node.type !== docxSchema.nodes.field) continue

			const field = legacyFieldOf(part, node)

			if (field === undefined) continue

			const box = field.type === "FORMTEXT" ? undefined : inside(editor, at, at + node.nodeSize, page, x, y)

			if (box !== undefined)
				return {
					kind: "control",
					story,
					pos: at,
					...(other ? { atom: true as const } : {}),
					box,
					part: field.type === "FORMCHECKBOX" ? "checkbox" : "list"
				}

			other = true
		}

		return undefined
	}
}

export const FORM_HITS: readonly ObjectHitProvider[] = [CONTROLS]
