import type { Node } from "prosemirror-model"
import { docxSchema } from "../edit/index"
import { markVanishes } from "../layout/content"
import { SOURCE_MAP_INTS, type PageDisplayList } from "../layout/index"
import { Item, type StoryPart } from "../model/index"
import type { ParagraphProps } from "../props/index"
import type { StoryEdits } from "./edits"

// Paragraphs whose marks the view hides (a tracked mark, w:vanish, w:specVanish, a field shown as its code) are laid
// out as one with the paragraphs after them, under the first one's source. Which paragraphs of the editing document a
// source shows, and the part of its text each laid out.

const nodes = docxSchema.nodes

export interface Block {
	readonly node: Node
	readonly pos: number
}

// A paragraph of the editing document on the pages.
export interface Located extends Block {
	readonly shadow: Node
	readonly part: StoryPart
	// Its item in `part`.
	readonly item: number
	// The part [from, to] of its source's text it laid out: all of it when the source shows it alone.
	readonly from: number
	readonly to: number
	// The paragraphs its source shows, in order, when they are several.
	group: readonly Located[] | undefined
}

export class JoinedParagraphs {
	private readonly story: StoryEdits
	// Whether a page shows paragraph `item` of `part` under a source of its own.
	private readonly shown: (block: Block, part: number, item: number) => boolean
	private readonly props = new WeakMap<Node, ParagraphProps>()

	constructor(story: StoryEdits, shown: (block: Block, part: number, item: number) => boolean) {
		this.story = story
		this.shown = shown
	}

	// The paragraph source paragraph (part, item) stands for, as if shown alone.
	paragraph(part: number, item: number): Located | undefined {
		const found = this.story.paragraphOf(part, item)

		if (found === undefined) return undefined

		const src = found.shadow.attrs["src"]

		return {
			pos: found.pos,
			node: found.node,
			shadow: found.shadow,
			part: found.layoutPart,
			item: typeof src === "number" ? src : -1,
			from: 0,
			to: Infinity,
			group: undefined
		}
	}

	// `first` (source `source` of `page`'s) with the paragraphs joined to it, itself when there are none.
	with(first: Located, page: PageDisplayList, source: number): Located {
		const pool = page.sourceMapPool
		const start = page.sourceMapRanges[source * 2] ?? 0
		const end = page.sourceMapRanges[source * 2 + 1] ?? 0
		const lastPart = pool[end - SOURCE_MAP_INTS] ?? -1
		const lastItem = pool[end - SOURCE_MAP_INTS + 1] ?? -1
		const beyond = end > start && !holds(first, lastPart, lastItem)

		// Its text ends in it, and nothing after it is joined.
		if (!beyond && !this.joinsNext(first)) return first

		const members = [first]
		// The paragraph the text ends in; those after it that laid out nothing are told by the marks alone.
		const last = beyond ? this.holder(lastPart, lastItem) : -1

		for (let at = first; ;) {
			const block = this.beside(at, 1)
			const key = block === undefined ? undefined : this.story.keyOf(block.pos, block.node)

			if (block === undefined || key === undefined) break
			if (block.pos > last && (!this.joinsNext(at) || this.shown(block, key.part, key.item))) break

			const next = this.paragraph(key.part, key.item)

			if (next === undefined) break

			members.push(next)
			at = next
		}

		if (members.length === 1) return first

		const group = ranges(members, pool, start, end, (page.sourceTexts[source] ?? "").length)

		for (const member of group) member.group = group

		return group[0] ?? first
	}

	// The paragraph before `block` it may be joined to, undefined for none.
	before(block: Block): Block | undefined {
		const found = this.beside(block, -1)
		const key = found === undefined ? undefined : this.story.keyOf(found.pos, found.node)
		const part = key === undefined ? undefined : this.story.edits.model.parts[key.part]

		if (found === undefined || key === undefined || part === undefined) return undefined

		return this.joinsNext({ node: found.node, part, item: key.item }) || inField(part, key.item) ? found : undefined
	}

	// Whether paragraph `item` of part `part` is in a frame (w:framePr).
	framed(part: number, item: number): boolean {
		const found = this.paragraph(part, item)

		return found !== undefined && this.story.context.resolver.paragraph(this.propsOf(found)).props.frame !== undefined
	}

	// Whether the view hides a paragraph's mark (layout/content.ts markHidden, but for fields shown as their codes).
	private joinsNext(paragraph: { readonly node: Node; readonly part: StoryPart; readonly item: number }): boolean {
		if (paragraph.part.paragraphMarkHidden(paragraph.item, this.story.edits.view)) return true

		const { resolver } = this.story.context

		return markVanishes(resolver.paragraphMark(resolver.paragraph(this.propsOf(paragraph))), false)
	}

	private propsOf({ node, part, item }: { readonly node: Node; readonly part: StoryPart; readonly item: number }): ParagraphProps {
		let props = this.props.get(node)

		if (props === undefined) {
			props = this.story.context.store.paragraphLook(part.document, part.paragraphs.pPr[part.paragraphRow(item)] ?? -1)
			this.props.set(node, props)
		}

		return props
	}

	// The position of the paragraph holding item `item` of `part`, -1 for none.
	private holder(part: number, item: number): number {
		const model = this.story.edits.model.parts[part]
		let at = item

		while (model !== undefined && at >= 0 && model.kinds[at] !== Item.Paragraph) at = model.parent(at)

		return model === undefined || at < 0 ? -1 : (this.story.paragraphOf(part, at)?.pos ?? -1)
	}

	// The paragraph right after `block` (dir 1) or before it (-1) in the same flow, through content controls.
	private beside(block: Block, dir: 1 | -1): Block | undefined {
		const $pos = this.story.document.resolve(block.pos)
		let depth = $pos.depth
		let index = $pos.index() + dir
		let edge = dir > 0 ? block.pos + block.node.nodeSize : block.pos

		while (index < 0 || index >= $pos.node(depth).childCount) {
			if (depth === 0 || $pos.node(depth).type !== nodes.sdt) return undefined

			edge = dir > 0 ? $pos.after(depth) : $pos.before(depth)
			depth--
			index = $pos.index(depth) + dir
		}

		let node: Node | null = $pos.node(depth).child(index)

		if (dir < 0) edge -= node.nodeSize

		while (!node.isTextblock) {
			const inner: Node | null = node.type !== nodes.sdt ? null : dir > 0 ? node.firstChild : node.lastChild

			if (inner === null) return undefined

			edge = dir > 0 ? edge + 1 : edge + node.nodeSize - 1 - inner.nodeSize
			node = inner
		}

		return { node, pos: edge }
	}
}

// The paragraph of `located`'s source holding textblock `pos`.
export function memberOf(located: Located, pos: number): Located | undefined {
	if (located.pos === pos) return located

	return located.group?.find(member => member.pos === pos)
}

// The paragraph of `located`'s source text offset `at` is in. Where two meet: the one with text after it, or with
// `before` the one with text before it; one that laid out nothing only when none did.
export function memberAt(located: Located, at: number, before = false): Located {
	const group = located.group

	if (group === undefined) return located

	let found: Located | undefined

	for (const member of group) {
		if (member.to <= member.from || at < member.from || at > member.to) continue

		found = member

		if (before || at < member.to) break
	}

	return found ?? group[group.length - 1] ?? located
}

function holds(paragraph: Located, part: number, item: number): boolean {
	return paragraph.part.index === part && item >= paragraph.item && item < paragraph.part.end(paragraph.item)
}

// `members` with the part of the text (`length` long) each laid out, from the source's map [start, end) of `pool`: the
// text of one ends where the next one's starts, and one that laid out nothing stands between them.
function ranges(members: readonly Located[], pool: Int32Array, start: number, end: number, length: number): Located[] {
	const starts = members.map(member => {
		for (let k = start; k + SOURCE_MAP_INTS <= end; k += SOURCE_MAP_INTS)
			if (holds(member, pool[k] ?? -1, pool[k + 1] ?? -1)) return pool[k + 2] ?? 0

		return -1
	})
	const out: Located[] = []
	let to = length

	for (let k = members.length - 1; k >= 0; k--) {
		const member = members[k]
		const from = starts[k] ?? -1

		if (member === undefined) continue

		out.unshift({ ...member, from: from < 0 ? to : from, to })

		if (from >= 0) to = from
	}

	return out
}

// Whether the mark of paragraph `item` lies in a field: shown as its code, the field joins its paragraphs.
function inField(part: StoryPart, item: number): boolean {
	const fields = part.fields
	const end = part.end(item)

	for (let field = 0; field < fields.count; field++)
		if (fields.simple[field] !== 1 && (fields.begin[field] ?? -1) < end && (fields.end[field] ?? -1) >= end) return true

	return false
}
