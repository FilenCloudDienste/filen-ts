import { PdfWriteError } from "./errors"
import { ByteWriter } from "./bytes"
import { pdfName, PdfRaw, PdfRef, type PdfDict, type PdfValue } from "./objects"

// The logical structure of a tagged PDF (ISO 32000-1 §14.7-14.8; ISO 14289-1 for PDF/UA): a tree of
// structure elements in reading order whose leaves are marked-content sequences (MCIDs on a page) and
// annotations (OBJR). Painters open and close elements in document order; an element may span pages.
//
// The standard types of §14.8.4 are used as is; any other type needs `role`, a standard type it maps to
// (written to the RoleMap). Headings are H1-H6 and must not skip levels (ISO 14289-1 §7.4.2); figures and
// formulas need `alt`; table header cells need `scope`.

export const STANDARD_TYPES = new Set([
	"Document",
	"Part",
	"Art",
	"Sect",
	"Div",
	"BlockQuote",
	"Caption",
	"TOC",
	"TOCI",
	"Index",
	"NonStruct",
	"Private",
	"P",
	"H",
	"H1",
	"H2",
	"H3",
	"H4",
	"H5",
	"H6",
	"L",
	"LI",
	"Lbl",
	"LBody",
	"Table",
	"TR",
	"TH",
	"TD",
	"THead",
	"TBody",
	"TFoot",
	"Span",
	"Quote",
	"Note",
	"Reference",
	"BibEntry",
	"Code",
	"Link",
	"Annot",
	"Ruby",
	"RB",
	"RT",
	"RP",
	"Warichu",
	"WT",
	"WP",
	"Figure",
	"Formula",
	"Form"
])

export interface PdfStructOptions {
	// A standard type the element's own type maps to (required for a non-standard type).
	readonly role?: string
	// Alternate description (§14.9.3): required for Figure and Formula.
	readonly alt?: string
	// Replacement text (§14.9.4).
	readonly actualText?: string
	// Expansion of an abbreviation (§14.9.5).
	readonly expansion?: string
	// BCP 47 language when it differs from the document's.
	readonly lang?: string
	readonly title?: string
	// Table attributes (§14.8.5.7).
	readonly scope?: "Row" | "Column" | "Both"
	readonly rowSpan?: number
	readonly colSpan?: number
	// List numbering (§14.8.5.5) for an L element.
	readonly listNumbering?: "None" | "Disc" | "Circle" | "Square" | "Decimal" | "UpperRoman" | "LowerRoman" | "UpperAlpha" | "LowerAlpha"
	// Layout bounding box (px of the page it first appears on), for Figure, Formula and Table.
	readonly bbox?: readonly [number, number, number, number]
}

// The tree lives in typed arrays, not an object per element: a tagged spreadsheet holds a structure element per
// cell. A kid of an element is a number in a list linked through `kidNext`: another element (its index, >= 0 and
// below OBJR_BASE), marked content on a page (-1 - (page * MCID_SPAN + mcid)), or an annotation (OBJR_BASE + its
// index in `objrs`).
const MCID_SPAN = 2 ** 24
const OBJR_BASE = 2 ** 40

function mcrKid(page: number, mcid: number): number {
	return -1 - (page * MCID_SPAN + mcid)
}

function mcrPage(kid: number): number {
	return Math.floor((-1 - kid) / MCID_SPAN)
}

const NO_OPTIONS: PdfStructOptions = Object.freeze({})

// Number tree nodes (the parent tree, ISO 32000-1 §7.9.7) hold at most this many keys or kids each.
export const PARENT_TREE_FANOUT = 64

// Grown by doubling; the new tail is zero (callers set every slot they hand out).
function grow<T extends { readonly length: number; set(source: ArrayLike<number>): void }>(
	array: T,
	needed: number,
	make: (length: number) => T
): T {
	if (needed <= array.length) return array

	const next = make(Math.max(needed, array.length * 2))

	next.set(array)

	return next
}

const int32 = (length: number): Int32Array<ArrayBuffer> => new Int32Array(length)
const float64 = (length: number): Float64Array<ArrayBuffer> => new Float64Array(length)

export class StructTree {
	private count = 1
	private types = new Uint16Array(64)
	private parents = new Int32Array(64)
	// The page an element's own content starts on (-1: none yet).
	private pages = new Int32Array(64)
	private firstKids = new Int32Array(64)
	private lastKids = new Int32Array(64)
	private closed = new Uint8Array(64)
	// Only elements opened with options.
	private readonly options = new Map<number, PdfStructOptions>()
	private readonly typeNames: string[] = ["Document"]
	private readonly typeIds = new Map<string, number>([["Document", 0]])
	private kidValues = new Float64Array(64)
	private kidNext = new Int32Array(64)
	private kidCount = 0
	private readonly objrs: { readonly page: number; readonly ref: PdfRef }[] = []
	private readonly stack: number[] = [0]
	private readonly roles = new Map<string, string>()
	// Per page index: the element of each MCID.
	private readonly pageMcids = new Map<number, { nodes: Int32Array; length: number }>()
	private readonly pageKeys = new Map<number, number>()
	// Per parent tree key, in order: the page whose MCIDs it maps (>= 0), or -1 - the element of an annotation.
	private readonly keys: number[] = []

	constructor() {
		this.parents[0] = -1
		this.pages[0] = -1
		this.firstKids[0] = -1
		this.lastKids[0] = -1
	}

	get root(): number {
		return 0
	}

	get current(): number {
		return this.stack[this.stack.length - 1] ?? 0
	}

	// Elements, the Document root included.
	get size(): number {
		return this.count
	}

	typeOf(node: number): string {
		return node >= 0 && node < this.count ? (this.typeNames[this.types[node] ?? 0] ?? "Span") : "Span"
	}

	private typeId(type: string): number {
		let id = this.typeIds.get(type)

		if (id === undefined) {
			if (this.typeNames.length > 0xffff) throw new PdfWriteError("state", "Too many structure types")

			id = this.typeNames.length
			this.typeNames.push(type)
			this.typeIds.set(type, id)
		}

		return id
	}

	private addKid(node: number, value: number): void {
		const kid = this.kidCount++

		this.kidValues = grow(this.kidValues, kid + 1, float64)
		this.kidNext = grow(this.kidNext, kid + 1, int32)
		this.kidValues[kid] = value
		this.kidNext[kid] = -1

		const last = this.lastKids[node] ?? -1

		if (last === -1) this.firstKids[node] = kid
		else this.kidNext[last] = kid

		this.lastKids[node] = kid
	}

	open(type: string, options: PdfStructOptions = NO_OPTIONS): number {
		if (!STANDARD_TYPES.has(type)) {
			const role = options.role

			if (role === undefined || !STANDARD_TYPES.has(role))
				throw new PdfWriteError("state", `Structure type ${type} needs a standard role`)

			const known = this.roles.get(type)

			if (known !== undefined && known !== role)
				throw new PdfWriteError("state", `Structure type ${type} is already mapped to ${known}`)

			this.roles.set(type, role)
		}

		const parent = this.current
		const id = this.count
		const typeIndex = this.typeId(type)

		if (id + 1 > this.types.length) {
			const needed = id + 1

			this.types = grow(this.types, needed, length => new Uint16Array(length))
			this.parents = grow(this.parents, needed, int32)
			this.pages = grow(this.pages, needed, int32)
			this.firstKids = grow(this.firstKids, needed, int32)
			this.lastKids = grow(this.lastKids, needed, int32)
			this.closed = grow(this.closed, needed, length => new Uint8Array(length))
		}

		this.types[id] = typeIndex
		this.parents[id] = parent
		this.pages[id] = -1
		this.firstKids[id] = -1
		this.lastKids[id] = -1
		this.closed[id] = 0

		if (options !== NO_OPTIONS) this.options.set(id, options)

		this.count++
		this.addKid(parent, id)
		this.stack.push(id)

		return id
	}

	close(node: number): void {
		if (this.current !== node || node === 0)
			throw new PdfWriteError("unbalanced", "Structure elements must close in the order they opened")

		this.stack.pop()
		this.closed[node] = 1
	}

	// A new MCID on `page` for content of `node`.
	mark(node: number, page: number): number {
		if (!(node >= 0 && node < this.count) || this.closed[node] === 1)
			throw new PdfWriteError("state", "Marked content for a closed or unknown structure element")

		let mcids = this.pageMcids.get(page)

		if (mcids === undefined) {
			mcids = { nodes: new Int32Array(64), length: 0 }
			this.pageMcids.set(page, mcids)
			this.pageKeys.set(page, this.keys.length)
			this.keys.push(page)
		}

		const mcid = mcids.length

		if (mcid >= MCID_SPAN) throw new PdfWriteError("state", "Too much marked content on one page")

		mcids.nodes = grow(mcids.nodes, mcid + 1, int32)
		mcids.nodes[mcid] = node
		mcids.length++
		this.addKid(node, mcrKid(page, mcid))

		if (this.pages[node] === -1) this.pages[node] = page

		return mcid
	}

	pageKey(page: number): number | undefined {
		return this.pageKeys.get(page)
	}

	// The /StructParent key of an annotation on `page` belonging to `node`.
	annotation(node: number, page: number, ref: PdfRef): number {
		if (!(node >= 0 && node < this.count)) throw new PdfWriteError("state", "Annotation for an unknown structure element")

		this.addKid(node, OBJR_BASE + this.objrs.length)
		this.objrs.push({ page, ref })

		if (this.pages[node] === -1) this.pages[node] = page

		const key = this.keys.length

		this.keys.push(-1 - node)

		return key
	}

	// Writes the elements, the parent tree and the root; returns the StructTreeRoot ref. `pause` runs every
	// few hundred elements (object streams flushed, the host given a turn).
	async write(
		allocate: () => PdfRef,
		object: (ref: PdfRef, value: PdfValue) => void,
		pause: () => Promise<void>,
		pages: readonly PdfRef[],
		pageHeights: readonly number[]
	): Promise<PdfRef> {
		if (this.stack.length !== 1) throw new PdfWriteError("unbalanced", "Structure elements left open")

		const rootRef = allocate()
		const count = this.count
		// Object numbers, not PdfRef objects, until each is written; all allocated before the first pause, which
		// allocates object streams of its own.
		const ids = new Int32Array(count)

		for (let index = 0; index < count; index++) ids[index] = allocate().id

		const refOf = (node: number): PdfRef => new PdfRef(ids[node] ?? 0)
		const kidValues = this.kidValues
		const kidNext = this.kidNext
		// The page an element starts on: its own content's, else that of its first kid with one. Kids are opened
		// after their parent, so a pass from the last element back sees every kid's first.
		const first = new Int32Array(count)

		for (let node = count - 1; node >= 0; node--) {
			let page = this.pages[node] ?? -1

			for (let kid = this.firstKids[node] ?? -1; page === -1 && kid !== -1; kid = kidNext[kid] ?? -1) {
				const value = kidValues[kid] ?? 0

				page = value >= OBJR_BASE ? (this.objrs[value - OBJR_BASE]?.page ?? -1) : value >= 0 ? (first[value] ?? -1) : mcrPage(value)
			}

			first[node] = page
		}

		for (let index = 0; index < count; index++) {
			if (index % 256 === 255) await pause()

			const page = first[index] ?? -1
			const pageRef = page === -1 ? undefined : pages[page]
			const kids: PdfValue[] = []

			for (let kid = this.firstKids[index] ?? -1; kid !== -1; kid = kidNext[kid] ?? -1) {
				const value = kidValues[kid] ?? 0

				if (value >= OBJR_BASE) {
					const objr = this.objrs[value - OBJR_BASE]

					if (objr !== undefined) kids.push({ Type: pdfName("OBJR"), Pg: pages[objr.page] ?? null, Obj: objr.ref })
				} else if (value >= 0) {
					kids.push(refOf(value))
				} else {
					const kidPage = mcrPage(value)
					const mcid = (-1 - value) % MCID_SPAN

					kids.push(kidPage === page ? mcid : { Type: pdfName("MCR"), Pg: pages[kidPage] ?? null, MCID: mcid })
				}
			}

			const o = this.options.get(index) ?? NO_OPTIONS
			const attributes: PdfDict[] = []

			if (o.scope !== undefined || o.rowSpan !== undefined || o.colSpan !== undefined) {
				attributes.push({
					O: pdfName("Table"),
					Scope: o.scope === undefined ? undefined : pdfName(o.scope),
					RowSpan: o.rowSpan,
					ColSpan: o.colSpan
				})
			}
			if (o.listNumbering !== undefined) attributes.push({ O: pdfName("List"), ListNumbering: pdfName(o.listNumbering) })
			if (o.bbox !== undefined && page !== -1) {
				const height = pageHeights[page] ?? 0
				const [x0, y0, x1, y1] = o.bbox

				attributes.push({ O: pdfName("Layout"), BBox: [x0 * 0.75, height - y1 * 0.75, x1 * 0.75, height - y0 * 0.75] })
			}

			object(refOf(index), {
				Type: pdfName("StructElem"),
				S: pdfName(this.typeOf(index)),
				P: index === 0 ? rootRef : refOf(this.parents[index] ?? 0),
				Pg: pageRef,
				K: kids.length === 1 ? kids[0] : kids,
				Alt: o.alt,
				ActualText: o.actualText,
				E: o.expansion,
				Lang: o.lang,
				T: o.title,
				A: attributes.length === 0 ? undefined : attributes.length === 1 ? attributes[0] : attributes
			})
		}

		const parentTree = await this.writeParentTree(allocate, object, pause, ids)
		const roleMap: Record<string, PdfValue> = {}

		for (const [type, role] of this.roles) roleMap[type] = pdfName(role)

		object(rootRef, {
			Type: pdfName("StructTreeRoot"),
			K: refOf(0),
			ParentTree: parentTree,
			ParentTreeNextKey: this.keys.length,
			RoleMap: this.roles.size === 0 ? undefined : roleMap
		})

		return rootRef
	}

	// The parent tree (§14.7.4.4) as a number tree: one /Nums object for a few keys, else leaves of at most
	// PARENT_TREE_FANOUT keys under balanced /Kids levels, so no single object holds every page. A page's MCID array
	// is written as raw syntax, without a PdfRef per element.
	private async writeParentTree(
		allocate: () => PdfRef,
		object: (ref: PdfRef, value: PdfValue) => void,
		pause: () => Promise<void>,
		ids: Int32Array
	): Promise<PdfRef> {
		const keys = this.keys
		const out = new ByteWriter()
		const nums = (from: number, to: number): PdfRaw => {
			out.reset()
			out.byte(0x5b)

			for (let key = from; key < to; key++) {
				const entry = keys[key] ?? -1

				if (key > from) out.space()

				out.int(key).space()

				if (entry < 0) {
					out.int(ids[-1 - entry] ?? 0).ascii(" 0 R")
					continue
				}

				const mcids = this.pageMcids.get(entry)

				out.byte(0x5b)

				for (let mcid = 0; mcid < (mcids?.length ?? 0); mcid++) {
					if (mcid > 0) out.space()

					out.int(ids[mcids?.nodes[mcid] ?? 0] ?? 0).ascii(" 0 R")
				}

				out.byte(0x5d)
			}

			out.byte(0x5d)

			// Serialized at once by `object`, so a view of the reused buffer is enough.
			return new PdfRaw(out.view())
		}
		const root = allocate()

		if (keys.length <= PARENT_TREE_FANOUT) {
			object(root, { Nums: nums(0, keys.length) })

			return root
		}

		let level: { readonly ref: PdfRef; readonly low: number; readonly high: number }[] = []

		for (let from = 0; from < keys.length; from += PARENT_TREE_FANOUT) {
			const to = Math.min(keys.length, from + PARENT_TREE_FANOUT)
			const ref = allocate()

			object(ref, { Limits: [from, to - 1], Nums: nums(from, to) })
			level.push({ ref, low: from, high: to - 1 })
			await pause()
		}

		while (level.length > PARENT_TREE_FANOUT) {
			const next: typeof level = []

			for (let from = 0; from < level.length; from += PARENT_TREE_FANOUT) {
				const group = level.slice(from, from + PARENT_TREE_FANOUT)
				const low = group[0]?.low ?? 0
				const high = group[group.length - 1]?.high ?? 0
				const ref = allocate()

				object(ref, { Limits: [low, high], Kids: group.map(kid => kid.ref) })
				next.push({ ref, low, high })
			}

			level = next
		}

		object(root, { Kids: level.map(kid => kid.ref) })

		return root
	}
}
