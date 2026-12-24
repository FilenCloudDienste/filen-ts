import type * as Mupdf from "mupdf"
import { collectFields, lazyPages } from "../fields"
import { AbandonedOriginals } from "./abandoned"
import { readTags, type TagIndex } from "./redactedTags"
import { emptyRemoved } from "./removed"

// What applying a page's marks has to know of the rest of the document, read when first asked and shared by the pages of
// one redaction, so that its cost does not grow with the document for each of them. It holds as long as only redactions
// change the document: what they remove is read again where it is used.
export class RedactionIndex {
	// Each page's index, by its object number.
	readonly pages: () => Map<number, number>
	// The fields whose value was removed, by object number.
	readonly cleared = new Set<number>()
	// The structure elements of the appearances that went with those values, and the elements above them, by object number.
	readonly undrawn = new Set<number>()
	readonly originals: AbandonedOriginals
	// What was taken off the pages, still to be emptied.
	readonly removed: Mupdf.PDFObject[] = []
	private readonly document: Mupdf.PDFDocument
	private tagIndex: TagIndex | null = null
	private fields: { readonly names: ReadonlyMap<number, string>; readonly byName: ReadonlyMap<string, Mupdf.PDFObject[]> } | null = null
	// The pages that list each annotation, by object numbers.
	private listing: ReadonlyMap<number, readonly number[]> | null = null

	constructor(document: Mupdf.PDFDocument) {
		this.document = document
		this.pages = lazyPages(document)
		this.originals = new AbandonedOriginals(document, this.pages)
	}

	get tags(): TagIndex {
		return (this.tagIndex ??= readTags(this.document))
	}

	// The fields of a field's fully qualified name, itself included: one field to PDF, but several objects once a page was
	// duplicated.
	sameNamed(field: Mupdf.PDFObject): readonly Mupdf.PDFObject[] {
		if (this.fields === null) {
			const { fields, names } = collectFields(this.document)
			const byName = new Map<string, Mupdf.PDFObject[]>()

			for (const { name, ref } of fields) {
				const known = byName.get(name)

				if (known === undefined) byName.set(name, [ref])
				else known.push(ref)
			}

			this.fields = { names, byName }
		}

		const name = this.fields.names.get(field.asIndirect())

		return (name === undefined ? undefined : this.fields.byName.get(name)) ?? []
	}

	// Whether a page other than `page` lists the annotation `number`.
	isListedElsewhere(page: Mupdf.PDFObject, number: number): boolean {
		this.listing ??= this.readListing()

		return (this.listing.get(number) ?? []).some(other => {
			let listed = false

			if (other !== page.asIndirect()) {
				this.document
					.newIndirect(other)
					.get("Annots")
					.forEach(entry => {
						if (entry.asIndirect() === number) listed = true
					})
			}

			return listed
		})
	}

	// Empties what was removed. At the end of the operation: in one of the document's history, MuPDF takes longer to delete
	// each annotation the more objects have changed before.
	emptyAllRemoved(): void {
		for (const object of this.removed.splice(0)) emptyRemoved(object)
	}

	private readListing(): Map<number, readonly number[]> {
		const listing = new Map<number, readonly number[]>()

		for (const page of this.pages().keys()) {
			// Shared by the annotations only it lists.
			const own = [page]

			this.document
				.newIndirect(page)
				.get("Annots")
				.forEach(entry => {
					const number = entry.asIndirect()
					const before = listing.get(number)

					if (number !== 0) listing.set(number, before === undefined ? own : [...before, page])
				})
		}

		return listing
	}
}

// ——— From one step of the editor's history to the next ———

interface KeptIndex {
	readonly index: RedactionIndex
	// A dictionary of the document nothing refers to (no redacted save writes it), numbered anew by each step that keeps
	// the index: an undo or a redo that changes the document changes the number with it.
	readonly stamp: Mupdf.PDFObject
	readonly count: number
}

const STAMP = "Count"
const kept = new WeakMap<Mupdf.PDFDocument, KeptIndex>()
let count = 0

// Takes the index the last step kept, when the document is as that step left it, else a new one. A step that fails
// keeps none.
export function takeIndex(document: Mupdf.PDFDocument): { readonly index: RedactionIndex; readonly keep: () => void } {
	const last = kept.get(document)
	const valid = last !== undefined && last.stamp.isDictionary() && last.stamp.get(STAMP).asNumber() === last.count ? last : null
	const index = valid?.index ?? new RedactionIndex(document)

	kept.delete(document)

	return {
		index,
		// The step changed the document, and is done.
		keep: () => {
			const stamp = valid?.stamp ?? document.addObject(document.newDictionary())

			count++
			stamp.put(STAMP, count)
			kept.set(document, { index, stamp, count })
		}
	}
}

// Another command is about to change the document.
export function forgetIndex(document: Mupdf.PDFDocument): void {
	kept.delete(document)
}
