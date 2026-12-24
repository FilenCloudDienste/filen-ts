import type { PdfPage, PdfRenderParams, PdfRenderTask, PdfTextContent, PdfViewport } from "../../dom/pdf/index"
import type { PdfEngineClient } from "../../dom/pdfedit/client"
import type { PdfOpenResult, PdfPageInfo, PdfPermission, PdfRenderValue, PdfTile } from "../../dom/pdfedit/protocol"
import type { PdfPageText } from "../../dom/pdfedit/text"
import type { PdfDomDocument } from "../pdf/types"
import { PageViewport } from "./viewport"

// The editor's engine (MuPDF in its worker) behind pdf.js's document contract, so the viewer's page column, text
// layer, find, links, outline, properties and printing run on it unchanged after the swap (PdfTextSource: a page's text
// lines become pdf.js text items, its links pdf.js link annotations, which go through the viewer's link gate).
// Rendering draws the engine's tiles into the canvas the column (or the print code) hands over. A document object is
// one revision: a change makes the next one (`next`), which hands out new page objects for the pages it touched only,
// so the column re-renders those and keeps the others' bitmaps and text layers.

// What the engine is asked: a PdfEngineClient.
export type PdfEditEngine = Pick<PdfEngineClient, "call" | "queued">

// What the viewer read of its pdf.js document before the swap, which the editor's engine does not serve: the
// document's information, restrictions, signatures and bookmarks (bookmarks until a change alters them: then the
// engine reads them).
export interface PdfDocumentFacts {
	readonly info: unknown
	readonly permissions: ReadonlySet<number> | null
	readonly signatures: unknown[] | null
	readonly outline: readonly unknown[] | null
}

export interface MupdfDocumentOptions {
	readonly pageCount: number
	// Device pixels per tile edge (PDF_TILE_DESKTOP / PDF_TILE_MOBILE).
	readonly tileSize: number
	readonly facts: PdfDocumentFacts
	// A read document's (the engine's read role) layout generation, which every request names; absent for a PDF. Its
	// outline is asked of the engine when first wanted.
	readonly generation?: number
}

interface PageEntry {
	readonly info: Promise<PdfPageInfo>
	readonly page: Promise<MupdfPage>
}

// The most pages one `pages` request reads: a long run of pages asked at once (every page read before, read again from
// a new revision) goes as a few requests, not one per page, and a visible page's tiles wait behind one at most.
const PAGES_PER_REQUEST = 64

// What one revision chain shares: the engine, page sizes and page objects, and each page's text.
class PageStore {
	readonly engine: PdfEditEngine
	readonly tileSize: number
	// What every request carries: the read document's generation, nothing for a PDF.
	readonly at: { readonly generation?: number }
	private readonly pages = new Map<number, PageEntry>()
	private readonly texts = new Map<number, Promise<PdfPageText>>()
	// The pages a view shows (its text layer or links read): their text stays until the view lets the page go. Any other
	// page's text (a whole-document read: compare, find, a form's runs) is held only while it is read.
	private readonly shown = new Set<number>()
	// The pages asked for in this task, read together once it ends.
	private asked: Map<number, PromiseWithResolvers<PdfPageInfo>> | null = null

	constructor(engine: PdfEditEngine, tileSize: number, generation: number | undefined) {
		this.engine = engine
		this.tileSize = tileSize
		this.at = generation === undefined ? {} : { generation }
	}

	page(index: number): Promise<MupdfPage> {
		let entry = this.pages.get(index)

		if (entry === undefined) {
			const info = this.info(index)

			entry = { info, page: info.then(read => new MupdfPage(this, index, read)) }
			this.pages.set(index, entry)
			// A failed read is not kept: the next ask reads again.
			entry.page.catch(() => {
				if (this.pages.get(index) === entry) this.pages.delete(index)
			})
		}

		return entry.page
	}

	// A page's size and label, asked with the other pages asked in the same task: each run of consecutive pages is one
	// request (of at most PAGES_PER_REQUEST pages).
	private info(index: number): Promise<PdfPageInfo> {
		let asked = this.asked

		if (asked === null) {
			const batch = new Map<number, PromiseWithResolvers<PdfPageInfo>>()

			asked = batch
			this.asked = batch
			queueMicrotask(() => {
				this.read(batch)
			})
		}

		let waiting = asked.get(index)

		if (waiting === undefined) {
			waiting = Promise.withResolvers()
			asked.set(index, waiting)
		}

		return waiting.promise
	}

	private read(asked: ReadonlyMap<number, PromiseWithResolvers<PdfPageInfo>>): void {
		if (this.asked === asked) this.asked = null

		const indices = [...asked.keys()].sort((a, b) => a - b)

		for (let start = 0; start < indices.length;) {
			let end = start + 1

			while (end < indices.length && end - start < PAGES_PER_REQUEST && indices[end] === (indices[end - 1] ?? 0) + 1) end++

			const run = indices.slice(start, end)

			this.engine.call("pages", { from: run[0] ?? 0, count: run.length, ...this.at }).then(
				pages => {
					for (const [offset, index] of run.entries()) {
						const page = pages[offset]

						if (page === undefined) asked.get(index)?.reject(new RangeError("no such page"))
						else asked.get(index)?.resolve(page)
					}
				},
				(error: unknown) => {
					for (const index of run) asked.get(index)?.reject(error)
				}
			)
			start = end
		}
	}

	// A page's text. `show`: a view shows the page, so its text stays until evict (or a change to the page).
	text(index: number, show: boolean): Promise<PdfPageText> {
		if (show) this.shown.add(index)

		let text = this.texts.get(index)

		if (text === undefined) {
			const read = this.engine.call("text", { page: index, ...this.at })

			text = read
			this.texts.set(index, read)
			read.then(
				() => {
					if (this.texts.get(index) === read && !this.shown.has(index)) this.texts.delete(index)
				},
				() => {
					if (this.texts.get(index) === read) this.texts.delete(index)
				}
			)
		}

		return text
	}

	// The pages a change touched: read anew (size, text, and a new page object).
	touch(pages: readonly number[]): void {
		for (const page of pages) {
			this.pages.delete(page)
			this.texts.delete(page)
		}
	}

	// The page order changed: every page's links name their targets by position, so no text read before holds.
	reorder(): void {
		this.texts.clear()
	}

	// The page left the view: its text and the engine's display list go; its size stays.
	evict(index: number): void {
		this.shown.delete(index)
		this.texts.delete(index)
		void this.engine.call("evict", { pages: [index], ...this.at }).catch(() => undefined)
	}
}

// The one text style every line uses: MuPDF gives positions and sizes, not the fonts the browser should measure with.
const TEXT_STYLE = "mupdf"
const STYLES = { [TEXT_STYLE]: { fontFamily: "sans-serif", ascent: 0.8, descent: -0.2, vertical: false } }

function textContent(text: PdfPageText): PdfTextContent & { readonly styles: typeof STYLES; readonly lang: null } {
	return {
		items: text.lines.map(line => ({
			str: line.str,
			dir: line.dir,
			transform: [line.size * line.dx, line.size * line.dy, -line.size * line.dy, line.size * line.dx, line.x, line.y],
			width: line.width,
			height: line.size,
			fontName: TEXT_STYLE,
			hasEOL: true
		})),
		styles: STYLES,
		lang: null
	}
}

function viewportRotation(rotation: number): 0 | 90 | 180 | 270 {
	const turn = ((rotation % 360) + 360) % 360

	return turn === 90 || turn === 180 || turn === 270 ? turn : 0
}

interface CanvasLike {
	readonly width: number
	readonly height: number
	getContext(kind: "2d"): CanvasRenderingContext2D | null
}

class MupdfPage implements PdfPage<ReadableStream> {
	// The engine's pages carry their own /Rotate and UserUnit already.
	readonly rotate = 0
	readonly userUnit = 1
	readonly label: string
	private readonly store: PageStore
	private readonly index: number
	private readonly width: number
	private readonly height: number

	constructor(store: PageStore, index: number, info: PdfPageInfo) {
		this.store = store
		this.index = index
		this.width = info.width
		this.height = info.height
		this.label = info.label
	}

	getViewport({ scale, rotation }: { scale: number; rotation?: number }): PdfViewport {
		return new PageViewport({ viewBox: [0, 0, this.width, this.height], scale, rotation: rotation ?? 0 })
	}

	// Tiles of the canvas's pixels at the viewport's scale times the transform's (the device pixel ratio), drawn as they
	// arrive; the transform's translation shifts the page under the canvas (a detail canvas over part of the page).
	// Cancelling drops the tiles still queued; one being drawn finishes.
	render(params: PdfRenderParams): PdfRenderTask {
		const context =
			(params.canvasContext as CanvasRenderingContext2D | undefined) ??
			(params.canvas as CanvasLike | undefined)?.getContext("2d") ??
			null

		if (context === null) return { promise: Promise.reject(new Error("no canvas to draw into")), cancel: () => undefined }

		const { viewport } = params
		const ratio = params.transform?.[0] ?? 1
		// The canvas's origin in the page's pixels.
		const originX = -Math.round(params.transform?.[4] ?? 0)
		const originY = -Math.round(params.transform?.[5] ?? 0)
		const scale = viewport.scale * ratio
		const rotation = viewportRotation(viewport.rotation)
		const width = context.canvas.width
		const height = context.canvas.height
		const size = this.store.tileSize
		// Printing draws the page as printed (pending redaction marks filled); pdf.js AnnotationMode 0 leaves annotations
		// and form fields out.
		const print = params.intent === "print" ? { annotations: params.annotationMode !== 0 } : undefined
		const cancels: (() => void)[] = []
		const tiles: Promise<void>[] = []
		let cancelled = false

		for (let y = 0; y < height; y += size) {
			for (let x = 0; x < width; x += size) {
				const tile: PdfTile = [originX + x, originY + y, originX + Math.min(width, x + size), originY + Math.min(height, y + size)]
				const queued = this.store.engine.queued("render", {
					page: this.index,
					scale,
					rotation,
					tile,
					priority: "visible",
					...this.store.at,
					...(print === undefined ? {} : { print })
				})

				cancels.push(queued.cancel)
				tiles.push(
					queued.promise.then((drawn: PdfRenderValue) => {
						const bitmap = drawn.bitmap as unknown as ImageBitmap

						if (!cancelled) context.drawImage(bitmap, drawn.tile[0] - originX, drawn.tile[1] - originY)

						drawn.bitmap.close()
					})
				)
			}
		}

		return {
			promise: Promise.all(tiles).then(() => {
				if (cancelled) throw new Error("cancelled")
			}),
			cancel: () => {
				cancelled = true

				for (const cancel of cancels) cancel()
			}
		}
	}

	streamTextContent(): ReadableStream {
		const text = this.store.text(this.index, true)

		return new ReadableStream({
			start: async controller => {
				try {
					controller.enqueue(textContent(await text))
					controller.close()
				} catch (error) {
					controller.error(error)
				}
			}
		})
	}

	async getTextContent(): Promise<PdfTextContent> {
		return textContent(await this.store.text(this.index, false))
	}

	// Its links as pdf.js gives link annotations: a URL, or an explicit destination by page index. The display intent is
	// a view's (the page is on screen); another (print) reads the page once.
	async getAnnotations(params?: { readonly intent?: "display" | "print" | "any" }): Promise<unknown[]> {
		const { links } = await this.store.text(this.index, params?.intent === "display")

		return links.map(link =>
			"url" in link
				? { subtype: "Link", rect: [...link.rect], url: link.url }
				: { subtype: "Link", rect: [...link.rect], dest: [link.page, { name: "XYZ" }, link.left, link.top, null] }
		)
	}

	cleanup(): boolean {
		this.store.evict(this.index)

		return true
	}
}

// A revision's outline, asked when first wanted (a failed ask is asked again) and shared by the revisions after it
// until a change may alter it.
class OutlineSource {
	private readonly read: () => Promise<readonly unknown[] | null>
	private value: Promise<readonly unknown[] | null> | null = null

	constructor(read: () => Promise<readonly unknown[] | null>) {
		this.read = read
	}

	get(): Promise<readonly unknown[] | null> {
		if (this.value === null) {
			const value = this.read()

			this.value = value
			value.catch(() => {
				if (this.value === value) this.value = null
			})
		}

		return this.value
	}
}

export class MupdfPdfDocument implements PdfDomDocument {
	readonly numPages: number
	readonly facts: PdfDocumentFacts
	readonly pageOrder: number
	private readonly store: PageStore
	private readonly outline: OutlineSource

	private constructor(store: PageStore, pageCount: number, pageOrder: number, facts: PdfDocumentFacts, outline: OutlineSource) {
		this.store = store
		this.numPages = pageCount
		this.pageOrder = pageOrder
		this.facts = facts
		this.outline = outline
	}

	static open(engine: PdfEditEngine, options: MupdfDocumentOptions): MupdfPdfDocument {
		const { generation, facts } = options
		// A PDF's outline is the viewer's until a change alters it; a read document's is asked of the engine.
		const outline = new OutlineSource(() =>
			generation === undefined ? Promise.resolve(facts.outline) : engine.call("outline", { generation })
		)

		return new MupdfPdfDocument(new PageStore(engine, options.tileSize, generation), options.pageCount, 0, facts, outline)
	}

	// The revision after a change that touched `pages` (or every page, after an undo or redo). `outline`: the change may
	// have altered the outline, which this revision reads again from the engine.
	next(pages: readonly number[], pageCount: number, outline = false): MupdfPdfDocument {
		// A move touches every position it shifts, two at least; any other change of the order changes the count.
		const reordered = pageCount !== this.numPages || pages.length > 1

		this.store.touch(pages)

		if (reordered) this.store.reorder()

		const engine = this.store.engine

		return new MupdfPdfDocument(
			this.store,
			pageCount,
			reordered ? this.pageOrder + 1 : this.pageOrder,
			this.facts,
			outline ? new OutlineSource(() => engine.call("editOutline", {})) : this.outline
		)
	}

	// The same revision without the author's restrictions (the owner password unlocked them, or a save made them the
	// user's own): its permissions read as none.
	unrestricted(): MupdfPdfDocument {
		return this.facts.permissions === null
			? this
			: new MupdfPdfDocument(this.store, this.numPages, this.pageOrder, { ...this.facts, permissions: null }, this.outline)
	}

	getPage(pageNumber: number): Promise<PdfPage<ReadableStream>> {
		return this.store.page(pageNumber - 1)
	}

	// Revisions of one chain share their page store, which drops the page objects of the pages a change touched.
	revises(other: unknown): boolean {
		return other instanceof MupdfPdfDocument && other.store === this.store
	}

	// A named destination as an explicit one in the engine's page space.
	async getDestination(id: string): Promise<unknown[] | null> {
		const point = await this.store.engine.call("destination", { name: id, ...this.store.at })

		return point === null ? null : [point.page, { name: "XYZ" }, point.left, point.top, null]
	}

	// A page reference of pdf.js's ({ num, gen }), as an outline read before the swap holds them.
	async getPageIndex(ref: unknown): Promise<number> {
		const object: unknown = typeof ref === "object" && ref !== null ? Reflect.get(ref, "num") : undefined

		if (typeof object !== "number") throw new TypeError("not a page reference")

		const point = await this.store.engine.call("destination", { pageObject: object })

		if (point === null) throw new RangeError("no such page")

		return point.page
	}

	getOutline(): Promise<readonly unknown[] | null> {
		return this.outline.get()
	}

	getMetadata(): Promise<{ readonly info: unknown }> {
		return Promise.resolve({ info: this.facts.info })
	}

	getPermissions(): Promise<ReadonlySet<number> | null> {
		return Promise.resolve(this.facts.permissions)
	}

	getSignatures(): Promise<unknown[] | null> {
		return Promise.resolve(this.facts.signatures)
	}
}

export function isMupdfDocument(document: unknown): document is MupdfPdfDocument {
	return document instanceof MupdfPdfDocument
}

// What the editor needs of the viewer's document before it is closed (PdfDocumentFacts), but its restrictions: the
// engine reads those itself (engineDocumentPermissions), from the file it opened, with the password it holds.
export async function readPdfDocumentFacts(document: PdfDomDocument): Promise<Omit<PdfDocumentFacts, "permissions">> {
	const [metadata, signatures, outline] = await Promise.all([
		document.getMetadata().catch(() => ({ info: null })),
		document.getSignatures?.().catch(() => null) ?? Promise.resolve(null),
		document.getOutline().catch(() => null)
	])

	return { info: metadata.info, signatures, outline }
}

// pdf.js PermissionFlag, by the engine's permission names.
const PDFJS_PERMISSION_FLAGS: readonly (readonly [PdfPermission, number])[] = [
	["print", 0x04],
	["edit", 0x08],
	["copy", 0x10],
	["annotate", 0x20],
	["form", 0x100],
	["accessibility", 0x200],
	["assemble", 0x400],
	["printHq", 0x800]
]

// The document's restrictions as pdf.js reports them (getPermissions), from what the engine read opening it: null
// when there are none (not encrypted, or unlocked with the owner password), else the flags of what is allowed.
export function engineDocumentPermissions(opened: Extract<PdfOpenResult, { readonly status: "open" }>): ReadonlySet<number> | null {
	if (opened.access === "owner" || opened.document.encryption === "None") return null

	const flags = new Set<number>()

	for (const [name, flag] of PDFJS_PERMISSION_FLAGS) if (opened.document.permissions[name]) flags.add(flag)

	return flags
}
