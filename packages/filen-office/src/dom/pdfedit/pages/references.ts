import type { PDFDocument, PDFObject } from "mupdf"
import {
	at,
	catalog,
	deref,
	destPageNum,
	items,
	MAX_DEPTH,
	MAX_NODES,
	nameOf,
	namedDests,
	numOf,
	pageAnnots,
	ref,
	targetDest,
	type NamedDests
} from "./objects"
import { linkKids, outlineTree, recountOutline } from "./outline"

// What deleting pages leaves pointing at them, removed: outline items (an item with surviving children stays as a
// heading without a destination), link annotations and GoTo actions on the remaining pages, named destinations, an
// OpenAction, form fields whose widgets were on those pages, and the structure tree's elements, ParentTree and IDTree
// entries for them. What still refers to a removed page (an article thread, a form's reset action, a chained action)
// then reaches an empty object, so a full save does not keep its content. MuPDF's deletePage leaves all of these
// dangling; rearrangePages handles some but rewrites the catalog outside the journal (it drops AcroForm,
// StructTreeRoot, PageLabels…), so it is never used on a live document.

// What a deletion takes, read before the pages go: their object numbers, their annotations' object numbers, those of
// the objects above their widgets in the form's tree, and the ParentTree keys their content and annotations use. A page
// or annotation a remaining page also lists is not taken.
export interface RemovedPages {
	readonly pages: ReadonlySet<number>
	readonly annots: ReadonlySet<number>
	readonly fields: ReadonlySet<number>
	readonly structKeys: ReadonlySet<number>
	// The annotations of the remaining pages, and the objects above their widgets.
	readonly keptAnnots: ReadonlySet<number>
	readonly keptFields: ReadonlySet<number>
}

export function collectRemoved(doc: PDFDocument, indices: readonly number[]): RemovedPages {
	const pages = new Set<number>()
	const annots = new Set<number>()
	const fields = new Set<number>()
	const structKeys = new Set<number>()
	const keptPages = new Set<number>()
	const keptAnnots = new Set<number>()
	const keptFields = new Set<number>()
	const doomed = new Set(indices)
	const count = doc.countPages()

	for (let index = 0; index < count; index++) {
		if (doomed.has(index)) continue

		const page = doc.findPage(index)
		const num = numOf(page)

		if (num !== null) keptPages.add(num)

		for (const annot of pageAnnots(page)) {
			const annotNum = numOf(annot)

			if (annotNum !== null) keptAnnots.add(annotNum)
			if (nameOf(ref(annot, "Subtype")) === "Widget") addParents(annot, keptFields)
		}
	}

	for (const index of doomed) {
		const page = doc.findPage(index)
		const num = numOf(page)

		if (num !== null && keptPages.has(num)) continue
		if (num !== null) pages.add(num)

		const key = at(page, "StructParents")

		if (key.isInteger()) structKeys.add(key.asNumber())

		for (const annot of pageAnnots(page)) {
			const annotNum = numOf(annot)

			if (annotNum !== null && keptAnnots.has(annotNum)) continue

			const annotKey = at(annot, "StructParent")

			if (annotNum !== null) annots.add(annotNum)
			if (annotKey.isInteger()) structKeys.add(annotKey.asNumber())
			if (nameOf(ref(annot, "Subtype")) === "Widget") addParents(annot, fields)
		}
	}

	return { pages, annots, fields, structKeys, keptAnnots, keptFields }
}

// Adds the object numbers of the fields above a widget; what is above one already in `found` is there too.
function addParents(widget: PDFObject, found: Set<number>): void {
	let node = ref(widget, "Parent")

	for (let depth = 0; depth < MAX_DEPTH; depth++) {
		const num = numOf(node)

		if (num === null || found.has(num)) return

		found.add(num)
		node = ref(node, "Parent")
	}
}

// Removes every reference to the removed pages (call after deleting them, inside the same operation).
export function pruneReferences(doc: PDFDocument, removed: RemovedPages): void {
	if (removed.pages.size === 0) return

	const named = namedDests(doc)
	const dead = (holder: PDFObject): boolean => {
		const dest = targetDest(holder)
		const page = dest === null ? null : destPageNum(dest, named)

		return page !== null && removed.pages.has(page)
	}

	pruneOutline(doc, dead)
	pruneLinks(doc, dead)
	pruneNamedDests(doc, removed, named)

	const root = catalog(doc)
	const open = ref(root, "OpenAction")

	if (!open.isNull() && dead(open)) root.delete("OpenAction")

	const goneFields = pruneFields(doc, removed)

	pruneStructure(doc, removed)

	pruneEmptyNodes(at(root, "Pages"), 0, { nodes: 0 })

	for (const num of removed.pages) unlink(doc.newIndirect(num), key => !KEPT_PAGE_KEYS.has(key))

	const emptied = new Set([...removed.annots, ...goneFields])

	for (const num of emptied) {
		const object = doc.newIndirect(num)

		// A field that still has widgets on other pages keeps its value. Nothing but its page and its structure element
		// refers to a link.
		if (removed.keptFields.has(num) || items(ref(object, "Kids")).length > 0 || nameOf(ref(object, "Subtype")) === "Link") continue

		unlink(object, (key, value) => ANNOT_CONTENT_KEYS.has(key) || (ANNOT_REFERENCE_KEYS.has(key) && !emptied.has(numOf(value) ?? -1)))
	}
}

// A page can hold any key, and there are few pages. Of the many annotations, fields and structure elements only the
// entries holding content go: each change costs a scan of the objects the operation already changed.
const KEPT_PAGE_KEYS: ReadonlySet<string> = new Set(["Type", "Parent", "MediaBox"])
const ANNOT_CONTENT_KEYS: ReadonlySet<string> = new Set([
	...["AP", "Contents", "RC", "Subj", "MK", "A", "AA"],
	...["V", "DV", "RV", "Opt", "I", "TU"],
	...["FS", "AF", "Sound", "Movie", "3DD", "RichMediaContent", "RO", "OverlayText"]
])
const ANNOT_REFERENCE_KEYS: ReadonlySet<string> = new Set(["Popup", "IRT", "Parent"])
const ELEMENT_CONTENT_KEYS: ReadonlySet<string> = new Set(["ActualText", "Alt", "E", "T", "Phoneme", "AF"])

// Unlinks the entries `drops` names from a removed dictionary. The objects they pointed at stay as they are: a
// duplicated page shares its original's content and resources.
function unlink(object: PDFObject, drops: (key: string, value: PDFObject) => boolean): void {
	const dict = deref(object)

	if (!dict.isDictionary()) return

	const keys: string[] = []

	dict.forEach((value, key) => {
		if (typeof key === "string" && drops(key, value)) keys.push(key)
	})

	for (const key of keys) dict.delete(key)
}

// MuPDF leaves a page tree node in place when its last page goes: the resources it handed down go. Returns whether
// `node` still leads to a page.
function pruneEmptyNodes(node: PDFObject, depth: number, budget: { nodes: number }): boolean {
	const kids = at(node, "Kids")

	if (!kids.isArray() || depth > MAX_DEPTH || budget.nodes++ > MAX_NODES) return true

	let used = false

	for (let index = 0; index < kids.length; index++) {
		if (pruneEmptyNodes(kids.get(index), depth + 1, budget)) used = true
	}

	if (!used && !ref(node, "Resources").isNull()) deref(node).delete("Resources")

	return used
}

function pruneOutline(doc: PDFDocument, dead: (holder: PDFObject) => boolean): void {
	const root = at(catalog(doc), "Outlines")

	if (!root.isDictionary()) return

	const budget = { nodes: 0 }

	pruneOutlineChildren(root, dead, 0, budget)

	const tree = outlineTree(doc)

	if (tree !== null) recountOutline(tree.order)
}

function pruneOutlineChildren(parent: PDFObject, dead: (holder: PDFObject) => boolean, depth: number, budget: { nodes: number }): void {
	if (depth > MAX_DEPTH) return

	const kept: PDFObject[] = []
	const seen = new Set<number>()
	let item = ref(parent, "First")

	while (!item.isNull() && budget.nodes++ < MAX_NODES) {
		const num = numOf(item)

		if (num !== null) {
			if (seen.has(num)) break

			seen.add(num)
		}

		const dict = deref(item)

		if (!dict.isDictionary()) break

		const next = ref(dict, "Next")

		pruneOutlineChildren(dict, dead, depth + 1, budget)

		if (dead(dict)) {
			if (!at(dict, "First").isNull()) {
				// A heading over surviving items: kept, going nowhere.
				dict.delete("Dest")
				dict.delete("A")
				kept.push(item)
			}
		} else kept.push(item)

		item = next
	}

	linkKids(parent, kept)
}

// Links to removed pages go; other annotations lose a GoTo action to one.
function pruneLinks(doc: PDFDocument, dead: (holder: PDFObject) => boolean): void {
	const count = doc.countPages()

	for (let index = 0; index < count; index++) {
		const page = doc.findPage(index)
		const annots = at(page, "Annots")

		if (!annots.isArray()) continue

		for (let slot = annots.length - 1; slot >= 0; slot--) {
			const annot = deref(annots.get(slot))

			if (!annot.isDictionary() || !dead(annot)) continue

			if (nameOf(ref(annot, "Subtype")) === "Link") annots.delete(slot)
			else {
				annot.delete("Dest")
				annot.delete("A")
			}
		}
	}
}

function pruneNamedDests(doc: PDFDocument, removed: RemovedPages, named: NamedDests): void {
	const root = catalog(doc)
	const old = at(root, "Dests")
	const deadDest = (value: PDFObject): boolean => {
		const page = destPageNum(value, named)

		return page !== null && removed.pages.has(page)
	}

	if (old.isDictionary()) {
		const keys: string[] = []

		old.forEach((value, key) => {
			if (typeof key === "string" && deadDest(value)) keys.push(key)
		})

		for (const key of keys) old.delete(key)
	}

	const tree = at(root, "Names", "Dests")

	if (tree.isDictionary()) filterTree(tree, "Names", value => !deadDest(value), true, 0)
}

// Filters a name or number tree in place, keeping entries `keep` accepts, emptied kids removed and /Limits rewritten
// from the entries left. Returns the node's first and last key objects, or null when it is empty.
export function filterTree(
	node: PDFObject,
	kind: "Names" | "Nums",
	keep: (value: PDFObject, key: PDFObject) => boolean,
	isRoot: boolean,
	depth: number
): readonly [PDFObject, PDFObject] | null {
	if (depth > MAX_DEPTH) return null

	let first: PDFObject | null = null
	let last: PDFObject | null = null
	const kids = at(node, "Kids")

	if (kids.isArray()) {
		for (let index = kids.length - 1; index >= 0; index--) {
			const kid = deref(kids.get(index))
			const limits = kid.isDictionary() ? filterTree(kid, kind, keep, false, depth + 1) : null

			if (limits === null) kids.delete(index)
			else {
				last ??= limits[1]
				first = limits[0]
			}
		}
	}

	const entries = at(node, kind)

	if (entries.isArray()) {
		for (let index = entries.length - 2; index >= 0; index -= 2) {
			if (!keep(entries.get(index + 1), deref(entries.get(index)))) {
				entries.delete(index + 1)
				entries.delete(index)
			}
		}

		if (entries.length >= 2) {
			first = deref(entries.get(0))
			last = deref(entries.get(entries.length - 2))
		}
	}

	if (first === null || last === null) {
		if (!isRoot) node.delete("Limits")

		return null
	}

	if (!isRoot) {
		const limits = at(node, "Limits")

		if (limits.isArray() && limits.length === 2) {
			limits.put(0, first)
			limits.put(1, last)
		}
	}

	return [first, last]
}

// Widgets on removed pages leave their fields; fields left without any widget leave the form. The form may not list a
// widget's field, nor the field its widget, so the fields above the removed widgets are judged too. Returns the object
// numbers of those widgets and fields.
function pruneFields(doc: PDFDocument, removed: RemovedPages): ReadonlySet<number> {
	const gone = new Set<number>()
	const form = at(catalog(doc), "AcroForm")
	const fields = at(form, "Fields")

	const budget = { nodes: 0 }
	const keepNode = (node: PDFObject, depth: number): boolean => {
		const dict = deref(node)

		if (!dict.isDictionary() || depth > MAX_DEPTH || budget.nodes++ > MAX_NODES) return true

		const num = numOf(node)
		const kids = at(dict, "Kids")
		let keep: boolean

		if (kids.isArray() && kids.length > 0) {
			for (let index = kids.length - 1; index >= 0; index--) {
				if (!keepNode(kids.get(index), depth + 1)) kids.delete(index)
			}

			keep = kids.length > 0 || (num !== null && removed.keptAnnots.has(num))

			// Left without kids, a widget that is its own field is its only one.
			if (keep && kids.length === 0) dict.delete("Kids")
		} else if (nameOf(ref(dict, "Subtype")) === "Widget") {
			const page = numOf(ref(dict, "P"))

			keep =
				(num !== null && removed.keptAnnots.has(num)) ||
				!((num !== null && removed.annots.has(num)) || (page !== null && removed.pages.has(page)))
		} else keep = num === null || !removed.fields.has(num) || removed.keptFields.has(num)

		if (!keep && num !== null) gone.add(num)

		return keep
	}

	if (fields.isArray()) {
		for (let index = fields.length - 1; index >= 0; index--) {
			if (!keepNode(fields.get(index), 0)) fields.delete(index)
		}
	}

	for (const num of removed.fields) {
		if (!gone.has(num) && !removed.keptFields.has(num)) keepNode(doc.newIndirect(num), 0)
	}

	const order = at(form, "CO")

	if (order.isArray()) {
		for (let index = order.length - 1; index >= 0; index--) {
			const num = numOf(order.get(index))

			if (num !== null && gone.has(num)) order.delete(index)
		}
	}

	return gone
}

// What becomes of a kid in the structure tree: it leads to content that remains, never led to any, or goes.
type StructKid = "content" | "empty" | "gone"

// Structure elements whose marked content, annotations or page were on removed pages: content items dropped, elements
// left without content dropped (an empty cell of theirs too), and their ParentTree and IDTree entries with them.
function pruneStructure(doc: PDFDocument, removed: RemovedPages): void {
	const root = at(catalog(doc), "StructTreeRoot")

	if (!root.isDictionary()) return

	const dropped = new Set<number>()
	const budget = { nodes: 0 }
	const onRemoved = (page: number | null): boolean => page !== null && removed.pages.has(page)
	const kidsOf = (element: PDFObject): PDFObject[] => {
		const kids = ref(element, "K")

		return deref(kids).isArray() ? items(kids) : kids.isNull() ? [] : [kids]
	}
	const keepKid = (kid: PDFObject, page: number | null, depth: number): StructKid => {
		const resolved = deref(kid)

		if (resolved.isInteger()) return onRemoved(page) ? "gone" : "content"
		if (!resolved.isDictionary()) return "content"

		const type = nameOf(ref(resolved, "Type"))
		const own = numOf(ref(resolved, "Pg")) ?? page

		if (type === "MCR") return onRemoved(own) ? "gone" : "content"

		if (type === "OBJR") {
			const object = numOf(ref(resolved, "Obj"))

			return onRemoved(own) || (object !== null && removed.annots.has(object)) ? "gone" : "content"
		}

		return keepElement(kid, page, depth + 1)
	}
	const dropElement = (element: PDFObject): void => {
		const num = numOf(element)

		if (num !== null) dropped.add(num)
		// Its text (/ActualText, /Alt, a title) repeats the page's.
		unlink(element, key => ELEMENT_CONTENT_KEYS.has(key))
	}
	// An element without content, and all below it.
	const dropEmpty = (element: PDFObject): void => {
		dropElement(element)

		for (const kid of kidsOf(deref(element))) dropEmpty(kid)
	}
	const keepElement = (element: PDFObject, inherited: number | null, depth: number): StructKid => {
		const dict = deref(element)

		if (!dict.isDictionary() || depth > MAX_DEPTH || budget.nodes++ > MAX_NODES) return "content"

		const ownPage = numOf(ref(dict, "Pg"))
		const page = ownPage ?? inherited
		const kids = ref(dict, "K")
		const list = kidsOf(dict)
		const fates = list.map(kid => keepKid(kid, page, depth))
		const lost = onRemoved(ownPage) || fates.includes("gone")
		const content = fates.includes("content")
		let kept = list.filter((_, index) => fates[index] !== "gone")

		if (lost && !content) {
			for (const kid of kept) dropEmpty(kid)

			kept = []
		}

		const changed = kept.length !== list.length

		if (changed) {
			if (kept.length === 0) dict.delete("K")
			else if (kept.length === 1 && !deref(kids).isArray()) dict.put("K", kept[0])
			else {
				const array = doc.newArray()

				for (const kid of kept) array.push(kid)

				dict.put("K", array)
			}
		}

		if (lost && !content) {
			// The tree's root stays the root.
			if (depth > 0) dropElement(element)

			return "gone"
		}

		if (onRemoved(ownPage)) dict.delete("Pg")

		return content || (page !== null && !onRemoved(page)) ? "content" : "empty"
	}

	keepElement(root, null, 0)

	const parentTree = at(root, "ParentTree")

	if (parentTree.isDictionary()) {
		filterTree(
			parentTree,
			"Nums",
			(value, key) => !(key.isInteger() && removed.structKeys.has(key.asNumber())) && !onlyDropped(value, dropped),
			true,
			0
		)
	}

	const idTree = at(root, "IDTree")

	if (idTree.isDictionary() && dropped.size > 0) {
		filterTree(
			idTree,
			"Names",
			value => {
				const num = numOf(value)

				return num === null || !dropped.has(num)
			},
			true,
			0
		)
	}
}

// True for a ParentTree value naming dropped elements only: an annotation's or image's element, or the elements of a
// content stream's marks (a form drawn on a removed page has an entry of its own).
function onlyDropped(value: PDFObject, dropped: ReadonlySet<number>): boolean {
	const list = deref(value)

	if (!list.isArray()) {
		const num = numOf(value)

		return num !== null && dropped.has(num)
	}

	let found = false

	for (let index = 0; index < list.length; index++) {
		const entry = list.get(index)
		const num = numOf(entry)

		if (num !== null && dropped.has(num)) found = true
		else if (!entry.isNull()) return false
	}

	return found
}
