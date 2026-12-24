import type * as Mupdf from "mupdf"
import { annotationStreams, drawnBy, emptyStream } from "./hiddenLayers"

// The originals a redaction leaves behind. MuPDF redacts a copy of each form and picture a page draws and gives the page
// resources of its own that list the copies. Where something else lists an original (the page tree's resources, another
// page's, those of a form, an annotation or the document's form), it stays in the file with all it shows, though no page
// may draw it any more. One nothing lists any more is not written.

const LISTED: readonly string[] = ["XObject", "Pattern", "ExtGState"]

// The number of what an entry of those brings in: of a graphics state, the group of its soft mask.
const listedBy = (map: string, entry: Mupdf.PDFObject): number => (map === "ExtGState" ? entry.get("SMask", "G") : entry).asIndirect()

// What brings objects into the file, by object number.
interface Listing {
	// The dictionaries that list each form, picture, pattern and soft mask group: a dictionary's own number, or for one
	// written inline that of the object holding it, negated.
	readonly lists: ReadonlyMap<number, ReadonlySet<number>>
	// The objects that have each of those dictionaries.
	readonly holders: ReadonlyMap<number, ReadonlySet<number>>
}

function readListing(document: Mupdf.PDFDocument): Listing {
	const lists = new Map<number, Set<number>>()
	const holders = new Map<number, Set<number>>()
	const add = (map: Map<number, Set<number>>, key: number, value: number): void => {
		const known = map.get(key)

		if (known === undefined) map.set(key, new Set([value]))
		else known.add(value)
	}
	const read = (resources: Mupdf.PDFObject, holder: number): void => {
		if (!resources.isDictionary()) return

		const dict = resources.asIndirect() || -holder
		const isKnown = resources.isIndirect() && holders.has(dict)

		add(holders, dict, holder)

		if (isKnown) return

		for (const map of LISTED) {
			resources.get(map).forEach(object => {
				add(lists, listedBy(map, object), dict)
			})
		}
	}

	for (let number = 1; number < document.countObjects(); number++) {
		const object = document.newIndirect(number)

		if (!object.isDictionary()) continue

		read(object.get("Resources"), number)

		// Asked first: a tagged document has far more structure elements, which have none.
		if (object.get("Subtype").isNull() || !isDrawnAnnotation(object)) continue

		for (const stream of annotationStreams(object)) {
			add(lists, stream.asIndirect(), -number)
			add(holders, -number, number)
		}
	}

	const root = document.getTrailer().get("Root")

	read(root.get("AcroForm", "DR"), root.asIndirect())

	return { lists, holders }
}

const isDrawnAnnotation = (object: Mupdf.PDFObject): boolean => object.get("AP").isDictionary() || object.get("MK").isDictionary()

// The page's annotations with an appearance.
function drawnAnnotations(page: Mupdf.PDFObject): number[] {
	const annotations: number[] = []

	page.get("Annots").forEach(annotation => {
		// A null entry answers no read.
		if (annotation.isDictionary() && isDrawnAnnotation(annotation)) annotations.push(annotation.asIndirect())
	})

	return annotations
}

const isDrawing = (object: Mupdf.PDFObject): boolean =>
	["Form", "Image"].includes(object.get("Subtype").asName()) || object.get("PatternType").asNumber() === 1

// Shared by the pages of one redaction (documentIndex.ts), in which what lists an original only gets less.
export class AbandonedOriginals {
	private readonly document: Mupdf.PDFDocument
	private readonly pages: () => ReadonlyMap<number, number>
	private listing: Listing | null = null
	// What each page read so far draws, by its object number, and how many of those pages draw each object.
	private readonly drawn = new Map<number, ReadonlySet<number>>()
	private readonly counts = new Map<number, number>()
	private unread: Set<number> | null = null

	constructor(document: Mupdf.PDFDocument, pages: () => ReadonlyMap<number, number>) {
		this.document = document
		this.pages = pages
	}

	// Called before a page is redacted; the function returned, after it, empties the forms, pictures and patterns the page
	// alone drew and no longer does.
	watch(page: Mupdf.PDFObject): () => void {
		const resources = page.getInheritable("Resources")
		const annotations = drawnAnnotations(page)
		const isListing = resources.isDictionary() && LISTED.some(map => resources.get(map).isDictionary())

		if (annotations.length === 0 && !isListing) return () => undefined

		const before = this.drawnOn(page.asIndirect())
		const own = new Set([page.asIndirect(), ...annotations])

		return () => {
			this.changed(page)

			const now = this.drawnOn(page.asIndirect())
			const left = new Set([...before].filter(number => !now.has(number)))
			const undecided = new Set(left)

			// `left`: what is not in the file any more, or empty. Something in it another page draws after all still lists what
			// it did.
			for (let grew = true; grew;) {
				grew = false

				for (const number of undecided) {
					if (!this.isHeld(number, left, own)) continue

					undecided.delete(number)

					const object = this.document.newIndirect(number)

					if (isDrawing(object) && !this.isDrawn(number)) emptyStream(object)
					else {
						left.delete(number)
						grew = true
					}
				}
			}
		}
	}

	// The page draws something else than before.
	changed(page: Mupdf.PDFObject): void {
		const number = page.asIndirect()

		for (const object of this.drawn.get(number) ?? []) this.counts.set(object, (this.counts.get(object) ?? 0) - 1)

		this.drawn.delete(number)
		this.unread?.add(number)
	}

	// Whether anything but the page (`own`) and `left` lists an object.
	private isHeld(object: number, left: ReadonlySet<number>, own: ReadonlySet<number>): boolean {
		const { lists, holders } = (this.listing ??= readListing(this.document))

		for (const dict of lists.get(object) ?? [])
			for (const holder of holders.get(dict) ?? []) if (!own.has(holder) && !left.has(holder)) return true

		return false
	}

	// Whether any page draws an object. Reads no more pages than it takes.
	private isDrawn(object: number): boolean {
		const isCounted = (): boolean => (this.counts.get(object) ?? 0) > 0

		this.unread ??= new Set([...this.pages().keys()].filter(page => !this.drawn.has(page)))

		for (const page of this.unread) {
			if (isCounted()) return true

			this.drawnOn(page)
		}

		return isCounted()
	}

	private drawnOn(page: number): ReadonlySet<number> {
		let drawn = this.drawn.get(page)

		if (drawn === undefined) {
			drawn = drawnBy(this.document.newIndirect(page))
			this.drawn.set(page, drawn)
			this.unread?.delete(page)

			for (const object of drawn) this.counts.set(object, (this.counts.get(object) ?? 0) + 1)
		}

		return drawn
	}
}
