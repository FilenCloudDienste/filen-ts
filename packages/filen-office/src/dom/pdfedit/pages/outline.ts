import type { PDFDocument, PDFObject } from "mupdf"
import { outlineText } from "../../pdf/outline"
import type { PdfEditOutlineNode } from "../protocol"
import { at, catalog, deref, destPageNum, MAX_NODES, namedDests, numbers, numOf, pageIndexByNum, ref, targetDest } from "./objects"

// The document outline (bookmarks, ISO 32000-1 §12.3.3) as the editor reads and changes it. It is read as pdf.js reads
// it (the viewer's outline before any edit): breadth first along indirect /First and /Next links, an item reached a
// second time skipped. An item is addressed by its path, its index among its parent's items at each level, the
// address the viewer's flattened outline gives (outlinePath). Every change relinks the items it touched (/First,
// /Last, /Prev, /Next, /Parent) and rewrites /Count up the tree.

export interface OutlineNode {
	// The item's reference (the root's: catalog /Outlines).
	readonly item: PDFObject
	readonly dict: PDFObject
	readonly kids: OutlineNode[]
	parent: OutlineNode | null
}

// The outline's tree, null without one. `order` is every node breadth first (parents before their items).
export function outlineTree(doc: PDFDocument): { readonly root: OutlineNode; readonly order: readonly OutlineNode[] } | null {
	const link = ref(catalog(doc), "Outlines")
	const dict = deref(link)

	if (!dict.isDictionary()) return null

	const root: OutlineNode = { item: link, dict, kids: [], parent: null }
	const order: OutlineNode[] = [root]
	const seen = new Set<number>()
	const queue: { readonly link: PDFObject; readonly parent: OutlineNode }[] = []
	const enqueue = (next: PDFObject, parent: OutlineNode): void => {
		const num = numOf(next)

		if (num === null || seen.has(num) || seen.size >= MAX_NODES) return

		seen.add(num)
		queue.push({ link: next, parent })
	}

	enqueue(ref(dict, "First"), root)

	for (let head = 0; head < queue.length; head++) {
		const entry = queue[head]

		if (entry === undefined) break

		const item = deref(entry.link)

		if (!item.isDictionary()) continue

		const node: OutlineNode = { item: entry.link, dict: item, kids: [], parent: entry.parent }

		entry.parent.kids.push(node)
		order.push(node)
		enqueue(ref(item, "First"), node)
		enqueue(ref(item, "Next"), entry.parent)
	}

	return { root, order }
}

// The node at `path` (the root for an empty one), or null.
export function outlineNode(root: OutlineNode, path: readonly number[]): OutlineNode | null {
	let node: OutlineNode | undefined = root

	for (const index of path) {
		node = node.kids[index]

		if (node === undefined) return null
	}

	return node
}

// Links `kids` under `parent` in order; `parentRef` (the parent's reference) is set as each one's /Parent when given.
export function linkKids(parent: PDFObject, kids: readonly PDFObject[], parentRef?: PDFObject): void {
	const first = kids[0]
	const last = kids.at(-1)

	if (first === undefined || last === undefined) {
		parent.delete("First")
		parent.delete("Last")

		return
	}

	parent.put("First", first)
	parent.put("Last", last)
	kids.forEach((item, index) => {
		const dict = deref(item)
		const previous = kids[index - 1]
		const next = kids[index + 1]

		if (previous === undefined) dict.delete("Prev")
		else dict.put("Prev", previous)

		if (next === undefined) dict.delete("Next")
		else dict.put("Next", next)

		if (parentRef !== undefined) dict.put("Parent", parentRef)
	})
}

// Rewrites /Count from the tree, children before parents (only where it differs): an open item counts its visible
// descendants, a closed one the same negated, the root what is visible. An item without a /Count that has items now
// (one just given its first) is open.
export function recountOutline(order: readonly OutlineNode[]): void {
	const adds = new Map<OutlineNode, number>()

	for (let index = order.length - 1; index >= 0; index--) {
		const node = order[index]

		if (node === undefined) continue

		let visible = 0

		for (const kid of node.kids) visible += 1 + (adds.get(kid) ?? 0)

		const isRoot = node.parent === null
		const count = at(node.dict, "Count")
		const open = isRoot || !count.isNumber() || count.asNumber() > 0
		const want = visible === 0 ? (isRoot ? 0 : null) : open ? visible : -visible

		if (want === null) {
			if (!count.isNull()) node.dict.delete("Count")
		} else if (!count.isNumber() || count.asNumber() !== want) node.dict.put("Count", want)

		adds.set(node, open ? visible : 0)
	}
}

// Every node of the tree under `root`, breadth first.
function breadthFirst(root: OutlineNode): OutlineNode[] {
	const order = [root]

	for (let head = 0; head < order.length; head++) order.push(...(order[head]?.kids ?? []))

	return order
}

// The outline's root, made (an indirect /Outlines) when the document has none or holds it directly: items name their
// parent by reference (/Parent). `tree` is the outline already read, its nodes kept.
function ensureRoot(doc: PDFDocument, tree = outlineTree(doc)): OutlineNode {
	if (tree !== null && tree.root.item.isIndirect()) return tree.root

	const made = doc.addObject(tree === null ? doc.newDictionary() : tree.root.dict)

	made.put("Type", doc.newName("Outlines"))
	catalog(doc).put("Outlines", made)

	const root: OutlineNode = { item: made, dict: deref(made), kids: tree?.root.kids ?? [], parent: null }

	for (const kid of root.kids) kid.parent = root

	linkKids(
		root.dict,
		root.kids.map(kid => kid.item),
		made
	)

	return root
}

function relink(node: OutlineNode): void {
	linkKids(
		node.dict,
		node.kids.map(kid => kid.item),
		node.item
	)
}

export class OutlineEditError extends Error {
	readonly reason: "noSuchItem" | "changed" | "intoItself"

	constructor(reason: "noSuchItem" | "changed" | "intoItself") {
		super(reason)
		this.reason = reason
	}
}

// The node at `path` whose title reads `title` (as the viewer showed it), else refused: an address read from an
// outline that is no longer the document's must not change another item.
function itemAt(doc: PDFDocument, path: readonly number[], title: string): { readonly root: OutlineNode; readonly node: OutlineNode } {
	const tree = outlineTree(doc)
	const node = tree === null || path.length === 0 ? null : outlineNode(tree.root, path)

	if (tree === null || node === null) throw new OutlineEditError("noSuchItem")

	const shown = at(node.dict, "Title")

	if (outlineText(shown.isString() ? shown.asString() : "") !== outlineText(title)) throw new OutlineEditError("changed")

	return { root: tree.root.item.isIndirect() ? tree.root : ensureRoot(doc, tree), node }
}

// A destination at the top of the page at 0-based `page`, the zoom kept. A null coordinate keeps the reader's current
// one (ISO 32000-1 Table 151), so the one along the shown page's height is written: the top of the crop box as the
// page shows it (/Rotate turns it clockwise), the other left null.
export function pageDest(doc: PDFDocument, page: number): PDFObject {
	const object = doc.findPage(page)
	const dict = deref(object)
	const crop = numbers(dict.getInheritable("CropBox"))
	const box = crop?.length === 4 ? crop : numbers(dict.getInheritable("MediaBox"))
	const [x0 = 0, y0 = 0, x1 = 612, y1 = 792] = box?.length === 4 ? box : []
	const rotate = deref(dict.getInheritable("Rotate"))
	const quarters = rotate.isNumber() ? ((Math.round(rotate.asNumber() / 90) % 4) + 4) % 4 : 0
	// Shown top edge: 0 -> top (max y), 90 -> left (min x), 180 -> bottom (min y), 270 -> right (max x).
	const top = quarters === 1 ? Math.min(x0, x1) : quarters === 2 ? Math.min(y0, y1) : quarters === 3 ? Math.max(x0, x1) : Math.max(y0, y1)
	const dest = doc.newArray()

	dest.push(object)
	dest.push(doc.newName("XYZ"))

	if (quarters % 2 === 0) {
		dest.push(doc.newNull())
		dest.push(top)
	} else {
		dest.push(top)
		dest.push(doc.newNull())
	}

	dest.push(doc.newNull())

	return dest
}

// A new item titled `title` going to `page`, among the items of the item at `parent` before its item `index` (at the
// end past the last).
export function addOutlineItem(doc: PDFDocument, parent: readonly number[], index: number, title: string, page: number): void {
	const root = ensureRoot(doc)
	const under = outlineNode(root, parent)

	if (under === null) throw new OutlineEditError("noSuchItem")

	const item = doc.addObject(doc.newDictionary())

	item.put("Title", doc.newString(title))
	item.put("Dest", pageDest(doc, page))
	under.kids.splice(Math.min(index, under.kids.length), 0, { item, dict: deref(item), kids: [], parent: under })
	relink(under)
	recountOutline(breadthFirst(root))
}

// Where the item at `path` titled `was` goes inside the document: its destination (a name, or an explicit array, copied
// so the caller may put it elsewhere). Refused when the item is gone, changed, or leads out of the document.
export function outlineItemDest(doc: PDFDocument, path: readonly number[], was: string): PDFObject {
	const dest = targetDest(itemAt(doc, path, was).node.dict)
	const value = dest === null ? null : deref(dest)

	if (value === null) throw new OutlineEditError("noSuchItem")
	if (value.isName()) return doc.newName(value.asName())
	if (value.isString()) return doc.newString(value.asString())

	const explicit = value.isDictionary() ? deref(at(value, "D")) : value

	if (explicit.isName()) return doc.newName(explicit.asName())
	if (explicit.isString()) return doc.newString(explicit.asString())
	if (!explicit.isArray() || explicit.length === 0) throw new OutlineEditError("noSuchItem")

	const copy = doc.newArray()

	for (let index = 0; index < explicit.length; index++) copy.push(explicit.get(index))

	return copy
}

export function renameOutlineItem(doc: PDFDocument, path: readonly number[], was: string, title: string): void {
	itemAt(doc, path, was).node.dict.put("Title", doc.newString(title))
}

// The item goes to the top of `page` (a URI or other action it had is replaced).
export function setOutlineItemPage(doc: PDFDocument, path: readonly number[], was: string, page: number): void {
	const { dict } = itemAt(doc, path, was).node

	dict.delete("A")
	dict.put("Dest", pageDest(doc, page))
}

// The item and everything under it.
export function deleteOutlineItem(doc: PDFDocument, path: readonly number[], was: string): void {
	const { root, node } = itemAt(doc, path, was)
	const parent = node.parent

	if (parent === null) throw new OutlineEditError("noSuchItem")

	parent.kids.splice(parent.kids.indexOf(node), 1)
	relink(parent)
	recountOutline(breadthFirst(root))
}

// The item (with everything under it) among the items of the item at `parent` (an address read before the move)
// before its item `index`, counted without the item moved.
export function moveOutlineItem(doc: PDFDocument, path: readonly number[], was: string, parent: readonly number[], index: number): void {
	const { root, node } = itemAt(doc, path, was)
	const from = node.parent
	const to = outlineNode(root, parent)

	if (from === null || to === null) throw new OutlineEditError("noSuchItem")

	for (let up: OutlineNode | null = to; up !== null; up = up.parent) {
		if (up === node) throw new OutlineEditError("intoItself")
	}

	from.kids.splice(from.kids.indexOf(node), 1)
	to.kids.splice(Math.min(index, to.kids.length), 0, node)
	node.parent = to

	if (from !== to) relink(from)

	relink(to)
	recountOutline(breadthFirst(root))
}

// Adds `items` (outline items made for this document, linked to one another as siblings) to its top level: before
// the first item going to a page after `afterPage` (0-based), else at the end. Pages inserted from another file bring
// their bookmarks to where their pages went.
export function mergeOutlineItems(doc: PDFDocument, items: readonly PDFObject[], afterPage: number): void {
	if (items.length === 0) return

	const root = ensureRoot(doc)
	const named = namedDests(doc)
	let pages: Map<number, number> | null = null
	const position = root.kids.findIndex(kid => {
		const dest = targetDest(kid.dict)
		const num = dest === null ? null : destPageNum(dest, named)

		if (num === null) return false

		pages ??= pageIndexByNum(doc)

		const page = pages.get(num)

		return page !== undefined && page > afterPage
	})
	const added = items.map((item): OutlineNode => ({ item, dict: deref(item), kids: [], parent: root }))

	root.kids.splice(position === -1 ? root.kids.length : position, 0, ...added)
	relink(root)

	// The added items' own subtrees are read from their links (they are not in the tree read above).
	for (const node of added) node.kids.push(...subtree(node))

	recountOutline(breadthFirst(root))
}

// The items under a node, read from its links (depth bounded by the node budget).
function subtree(node: OutlineNode): OutlineNode[] {
	const kids: OutlineNode[] = []
	const seen = new Set<number>()
	let link = ref(node.dict, "First")

	while (!link.isNull() && seen.size < MAX_NODES) {
		const num = numOf(link)

		if (num === null || seen.has(num)) break

		seen.add(num)

		const dict = deref(link)

		if (!dict.isDictionary()) break

		const kid: OutlineNode = { item: link, dict, kids: [], parent: node }

		kid.kids.push(...subtree(kid))
		kids.push(kid)
		link = ref(dict, "Next")
	}

	return kids
}

// The outline as pdf.js's getOutline shapes it.
export function readOutline(doc: PDFDocument): PdfEditOutlineNode[] {
	const tree = outlineTree(doc)

	if (tree === null) return []

	const made = new Map<OutlineNode, { title: string; dest: PdfEditOutlineNode["dest"]; items: PdfEditOutlineNode[] }>()
	const top: PdfEditOutlineNode[] = []

	for (const node of tree.order) {
		if (node.parent === null) continue

		const title = at(node.dict, "Title")
		const value = { title: title.isString() ? title.asString() : "", dest: destValue(node.dict), items: [] }

		const siblings = made.get(node.parent)?.items ?? top

		made.set(node, value)
		siblings.push(value)
	}

	return top
}

function destValue(item: PDFObject): PdfEditOutlineNode["dest"] {
	const dest = targetDest(item)
	const value = dest === null ? null : deref(dest)

	if (value === null) return null
	if (value.isName()) return value.asName()
	if (value.isString()) return value.asString()

	const explicit = value.isDictionary() ? at(value, "D") : value

	if (explicit.isName()) return explicit.asName()
	if (explicit.isString()) return explicit.asString()
	if (!explicit.isArray() || explicit.length === 0) return null

	const out: unknown[] = []

	for (let index = 0; index < explicit.length; index++) {
		const entry = explicit.get(index)

		if (index === 0) {
			const num = numOf(entry)
			const resolved = deref(entry)

			out.push(num !== null ? { num, gen: 0 } : resolved.isInteger() ? resolved.asNumber() : null)
		} else {
			const resolved = deref(entry)

			out.push(resolved.isName() ? { name: resolved.asName() } : resolved.isNumber() ? resolved.asNumber() : null)
		}
	}

	return out
}
