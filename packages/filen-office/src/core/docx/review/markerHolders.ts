import type { Node } from "prosemirror-model"
import type { Transaction } from "prosemirror-state"
import { NO_SOURCE, docxSchema, markerKey, type MarkerKind, type MarkerList } from "../edit/schema"

// Where a story's document holds its range markers and comment references, and the steps taking them out.

const nodes = docxSchema.nodes

// Where a marker of a story's document is held: an inline node of its own, a block's (or the story's)
// marker list, or the bytes of an atom or locked block (which the editor cannot change).
export type Holder =
	| { readonly kind: "inline"; readonly pos: number; readonly node: Node }
	| { readonly kind: "list"; readonly pos: number; readonly attr: "before" | "end"; readonly list: MarkerList }
	| { readonly kind: "bytes" }

function listHas(list: unknown, key: string): list is MarkerList {
	return Array.isArray(list) && (list as MarkerList).some(marker => markerKey(marker) === key)
}

// The top-level block holding a position (its index and start), moved forward over positions given in order: each
// lookup starts from the previous block instead of from the document's first.
export interface TopCursor {
	index: number
	offset: number
}

// The cursor at the block holding `pos` (offset <= pos < offset + nodeSize), undefined at the document's end.
export function topAt(doc: Node, cursor: TopCursor, pos: number): TopCursor | undefined {
	if (pos < cursor.offset || pos >= doc.content.size) return undefined

	for (let size = doc.child(cursor.index).nodeSize; cursor.offset + size <= pos; size = doc.child(cursor.index).nodeSize) {
		cursor.offset += size
		cursor.index++
	}

	return cursor
}

// What holderOf() reads of a resolved position.
interface Depths {
	readonly depth: number
	end(depth: number): number
	node(depth: number): Node
	before(depth: number): number
}

const BETWEEN_BLOCKS: Depths = {
	depth: 0,
	end: () => 0,
	node: () => {
		throw new RangeError("No node between top-level blocks")
	},
	before: () => 0
}

// doc.resolve(pos) read through the block at `top` (pos inside it or at its start).
function depthsIn(doc: Node, pos: number, top: TopCursor): Depths {
	const start = top.offset

	if (pos === start) return BETWEEN_BLOCKS

	const base = start + 1
	const inner = doc.child(top.index).resolve(pos - base)

	return {
		depth: inner.depth + 1,
		end: depth => base + inner.end(depth - 1),
		node: depth => inner.node(depth - 1),
		before: depth => (depth === 1 ? start : base + inner.before(depth - 1))
	}
}

// `top`: the block holding `pos` (topAt()), so it is not looked up from the document's start.
export function holderOf(doc: Node, pos: number, kind: MarkerKind, id: string, top?: TopCursor): Holder {
	const key = `${kind}:${id}`

	if (pos === doc.content.size) {
		const end = doc.attrs["end"]

		if (listHas(end, key)) return { kind: "list", pos: -1, attr: "end", list: end }
	}

	const node =
		pos >= doc.content.size
			? null
			: top === undefined
				? doc.nodeAt(pos)
				: pos === top.offset
					? doc.child(top.index)
					: doc.child(top.index).nodeAt(pos - top.offset - 1)

	if (node !== null) {
		if (node.isInline) {
			const own = node.type === nodes.marker || node.type === nodes.comment_ref

			if (
				own &&
				markerKey({
					src: NO_SOURCE,
					kind: node.type === nodes.comment_ref ? "commentReference" : (node.attrs["kind"] as MarkerKind),
					id: node.attrs["id"] as string | null
				}) === key
			)
				return { kind: "inline", pos, node }
		} else if (listHas(node.attrs["before"], key)) {
			return { kind: "list", pos, attr: "before", list: node.attrs["before"] as MarkerList }
		}
	}

	const $pos: Depths = top === undefined ? doc.resolve(pos) : depthsIn(doc, pos, top)

	for (let depth = $pos.depth; depth > 0; depth--) {
		if ($pos.end(depth) !== pos) break

		const end = $pos.node(depth).attrs["end"]

		if (listHas(end, key)) return { kind: "list", pos: $pos.before(depth), attr: "end", list: end }
	}

	return { kind: "bytes" }
}

// Steps taking markers out of lists (positions unchanged) and inline nodes out (from the back).
export function removeMarkers(tr: Transaction, holders: readonly { holder: Holder; key: string }[]): void {
	const lists = new Map<string, { pos: number; attr: "before" | "end"; keys: Set<string>; list: MarkerList }>()
	const inline: number[] = []

	for (const { holder, key } of holders) {
		if (holder.kind === "inline") {
			inline.push(holder.pos)
		} else if (holder.kind === "list") {
			const slot = `${String(holder.pos)}:${holder.attr}`
			const entry = lists.get(slot) ?? { pos: holder.pos, attr: holder.attr, keys: new Set<string>(), list: holder.list }

			entry.keys.add(key)
			lists.set(slot, entry)
		}
	}

	for (const { pos, attr, keys, list } of lists.values()) {
		const kept = list.filter(marker => !keys.has(markerKey(marker)))

		if (pos < 0) tr.setDocAttribute(attr, kept)
		else tr.setNodeAttribute(pos, attr, kept)
	}

	for (const pos of [...new Set(inline)].sort((a, b) => b - a)) tr.delete(pos, pos + 1)
}
