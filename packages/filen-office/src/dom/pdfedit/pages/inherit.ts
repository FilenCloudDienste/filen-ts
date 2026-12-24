import type { PDFDocument, PDFObject } from "mupdf"
import { deref, MAX_DEPTH, numOf, ref } from "./objects"
import { copyDirect } from "./ownCopies"

// The attributes a page inherits from the /Pages nodes above it (ISO 32000-1 Table 30). MuPDF's insertPage puts a page
// under the node of the page it joins, whose attributes may differ from the ones the page had.

// MediaBox first: a page without a CropBox shows its MediaBox.
const INHERITABLE = ["MediaBox", "CropBox", "Rotate", "Resources"] as const

type InheritableKey = (typeof INHERITABLE)[number]

interface InheritedEntry {
	// The object number of the /Pages node it comes from.
	readonly node: number | null
	readonly value: PDFObject
}

// The attributes a page takes from the nodes above it, by key.
export type PageInheritance = ReadonlyMap<InheritableKey, InheritedEntry>

// A new page's: whatever its node hands down is not its own.
export const NO_INHERITANCE: PageInheritance = new Map()

function inheritedEntry(page: PDFObject, key: InheritableKey): InheritedEntry | null {
	let node = ref(deref(page), "Parent")

	for (let depth = 0; depth < MAX_DEPTH; depth++) {
		const dict = deref(node)

		if (!dict.isDictionary()) return null

		const value = ref(dict, key)

		if (!value.isNull()) return { node: numOf(node), value }

		node = ref(dict, "Parent")
	}

	return null
}

// What `page` inherits where it stands: read before the page is moved.
export function pageInheritance(page: PDFObject): PageInheritance {
	const entries = new Map<InheritableKey, InheritedEntry>()

	for (const key of INHERITABLE) {
		const entry = ref(deref(page), key).isNull() ? inheritedEntry(page, key) : null

		if (entry !== null) entries.set(key, entry)
	}

	return entries
}

// What a page without the attribute, own or inherited, shows (an absent MediaBox: MuPDF's Letter).
function initialValue(doc: PDFDocument, page: PDFObject, key: InheritableKey): PDFObject | number | number[] {
	switch (key) {
		case "MediaBox":
			return [0, 0, 612, 792]
		case "CropBox": {
			const media = page.getInheritable("MediaBox")

			return media.isNull() ? [0, 0, 612, 792] : copyDirect(doc, media)
		}
		case "Rotate":
			return 0
		case "Resources":
			return doc.newDictionary()
	}
}

// Writes on `page`, now in its new place, the attributes it lacks and would take from other nodes than `before`: it
// looks as it did. Nothing is written where the same node (or none) hands them down.
export function keepInheritance(doc: PDFDocument, page: PDFObject, before: PageInheritance): void {
	const dict = deref(page)

	for (const key of INHERITABLE) {
		if (!ref(dict, key).isNull()) continue

		const was = before.get(key)
		const now = inheritedEntry(page, key)

		if (was === undefined ? now === null : was.node !== null && was.node === now?.node) continue

		dict.put(key, was === undefined ? initialValue(doc, dict, key) : copyDirect(doc, was.value))
	}
}
