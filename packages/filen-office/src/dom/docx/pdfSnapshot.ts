import {
	Item,
	OBJECT_INTS,
	Region,
	SOURCE_INTS,
	SourceInt,
	objectTurnsOf,
	ref,
	refItem,
	refPart,
	type DocumentLayout,
	type DocxModel,
	type LayoutEdits,
	type PageDisplayList,
	type PropertyResolver,
	type PropsStore,
	type RevisionView,
	type StoryPart
} from "../../core/docx/index"
import {
	PDF_LINK_INTS,
	type DocxPdfCell,
	type DocxPdfColumn,
	type DocxPdfDocument,
	type DocxPdfFace,
	type DocxPdfLinkTarget,
	type DocxPdfObject,
	type DocxPdfOutlineEntry,
	type DocxPdfPage,
	type DocxPdfRole,
	type DocxPdfStyle
} from "../../core/docx/pdf/types"
import { Emphasis, RunEffect } from "../../core/docx/layout/effects"
import { TurnInt, pageObjects, turnMatrixAt, turnRect, turnsOf } from "../../core/docx/layout/turns"
import { TrackedLook, type RunStyleInfo } from "../../core/docx/layout/styles"
import { TextEffectTables } from "../../core/docx/layout/textEffects"
import { symbolTable, type FontManager, type FontRequest, type FontSlot } from "../../core/fonts/index"
import { LINE_FLOATS, LINE_INTS, LineFloat, LineInt } from "../../core/text/index"
import { sliceClock, type SliceClock, type Slicing } from "../../core/slicing"
import { pdfLanguage } from "../../core/docx/pdf/lang"
import { coreProperties } from "../../core/opc/coreTitle"
import { raceSignal } from "../encryption/turns"
import {
	bookmarkParagraph,
	bookmarkPlaces,
	bookmarkSpelling,
	paragraphLinks,
	paragraphOf,
	sourceLinkMap,
	type BookmarkPlace
} from "./links"
import type { DocxPdfMarkup } from "./annotate"
import type { DocxMedia, DocxObjectData } from "./protocol"
import { revisionAuthorRgb } from "../../core/docx/pdf/review"

// A laid-out document as DocxPdfDocument: what the pages show (the layout's display lists, its styles with the
// face each draws with, the objects and pictures on them), with what a tagged PDF needs from the model beside
// them (each paragraph's role, the bookmarks, the headings). Built where the layout lives; plain data, so the
// painter may run in another realm (`copy` then gives every page arrays of its own, to transfer).

export interface DocxPdfLive {
	// The model the layout reads (an editor's overlay parts included).
	readonly model: DocxModel
	readonly layout: DocumentLayout
	readonly fonts: FontManager
	readonly resolver: PropertyResolver
	readonly store: PropsStore
	readonly view: RevisionView
	// An editor's edits as laid out: which source blocks overlay parts stand for, the rows of edited tables, and what
	// keeps the editor's own layout from merging overlays (it would move the pages) while they are read.
	readonly edits?: Pick<LayoutEdits, "sourceBlock" | "rows" | "holdCompaction"> | undefined
	// Brings an editor's layout up to date before its pages are read; absent: the layout's run under way ends first.
	readonly settle?: (() => Promise<void>) | undefined
	objects(ids: readonly number[]): Promise<readonly DocxObjectData[]>
	// Called unbound: what reading needs is all it may hold (a snapshot's reader keeps it for the export).
	readonly media: (partName: string) => Promise<DocxMedia | null>
	// What the review mode adds: comments written as notes (DocxPdfDocument.comments) and change bars in `barColor`
	// (DocxPdfPage.changeBars); absent: none. "pages": placed on the pages the snapshot reads, which it keeps until it
	// has read them all; "placed": placed where the layout has them already.
	readonly markup?:
		| { readonly kind: "pages"; readonly barColor: number; read(pages: readonly PageDisplayList[]): DocxPdfMarkup }
		| { readonly kind: "placed"; readonly barColor: number; read(): DocxPdfMarkup }
}

export interface DocxPdfSnapshotOptions {
	// Copies the layout's arrays (the snapshot is transferred; the layout keeps its own).
	readonly copy?: boolean
	// The title when the document names none: its file name without the extension.
	readonly title: string
	readonly signal?: { readonly aborted: boolean }
	// Gives the host a turn between pages once a slice is up (none: never).
	readonly slicing?: Slicing
}

export class DocxPdfSnapshotError extends Error {
	constructor(message: string) {
		super(message)

		this.name = "DocxPdfSnapshotError"
	}
}

const MAX_EMBEDDED_FACE = 32 * 1024 * 1024
const SLOTS: readonly FontSlot[] = ["ascii", "hAnsi", "eastAsia", "cs"]
const BLACK = 0x000000ff
const HEX = /^[0-9A-Fa-f]{6}$/
const IMAGE_FORMATS = new Set(["png", "jpeg", "gif", "bmp", "webp", "tiff"])
// Objects asked for at once by a sliced snapshot.
const OBJECT_CHUNK = 8

// A text style's colour (0xRRGGBBAA): a tracked change's author's, as the Markup view draws it, else its own.
function textColor(info: RunStyleInfo | undefined): number {
	const author = info === undefined || info.revision === TrackedLook.NONE ? undefined : revisionAuthorRgb(info.author)

	if (author !== undefined) return (author * 256 + 255) >>> 0

	const color = info?.color

	return color !== undefined && HEX.test(color) ? (Number.parseInt(color, 16) * 256 + 255) >>> 0 : BLACK
}

function checkAbort(signal: { readonly aborted: boolean } | undefined): void {
	if (signal?.aborted === true) throw Object.assign(new Error("The PDF export was aborted"), { name: "AbortError" })
}

// The request a layout style was made from (layout/styles.ts RunStyles.make): the slot whose family resolves
// to the style's font. A style made for a symbol override (w:sym) matches none and keeps its resolved face.
function requestOf(layout: DocumentLayout, fonts: FontManager, id: number): FontRequest | undefined {
	const style = layout.styles.get(id)
	const run = layout.styleInfo[id]?.run

	if (run === undefined) return undefined

	for (const slot of SLOTS) {
		const complex = slot === "cs"
		const family =
			slot === "ascii"
				? run.fonts.ascii
				: slot === "hAnsi"
					? run.fonts.hAnsi
					: slot === "eastAsia"
						? run.fonts.eastAsiaUsesAscii
							? run.fonts.ascii
							: run.fonts.eastAsia
						: run.fonts.cs
		const request: FontRequest = { family, bold: complex ? run.boldCs : run.bold, italic: complex ? run.italicCs : run.italic, slot }

		if (fonts.resolve(request) === style.font) return request
	}

	return undefined
}

async function stylesOf(
	layout: DocumentLayout,
	fonts: FontManager,
	signal: { readonly aborted: boolean } | undefined
): Promise<{ styles: DocxPdfStyle[]; faces: DocxPdfFace[]; textEffects: TextEffectTables }> {
	const table = layout.styles
	const textEffects = new TextEffectTables()
	const faces: DocxPdfFace[] = []
	const faceIndex = new Map<string, number>()
	const styles: DocxPdfStyle[] = []
	const addFace = (key: string, face: () => Promise<DocxPdfFace>): Promise<number> => {
		const known = faceIndex.get(key)

		if (known !== undefined) return Promise.resolve(known)

		return face().then(value => {
			const again = faceIndex.get(key)

			if (again !== undefined) return again

			faces.push(value)
			faceIndex.set(key, faces.length - 1)

			return faces.length - 1
		})
	}

	for (let id = 0; id < table.count; id++) {
		checkAbort(signal)

		const style = table.get(id)
		const info = layout.styleInfo[id]
		const run = info?.run
		const request = requestOf(layout, fonts, id)
		const font = style.font
		const slot: FontSlot = request?.slot ?? "ascii"
		let face: number

		if (request === undefined) {
			face = await addFace(`resolved:${font.id}`, () =>
				Promise.resolve({
					kind: "bundled",
					family: font.generic === "monospace" ? "cousine" : font.generic === "serif" ? "tinos" : "arimo",
					weight: font.weight,
					italic: font.italic
				})
			)
		} else {
			const source = fonts.pdfFace(request)

			if (source.kind === "bundled") {
				face = await addFace(`bundled:${source.family}:${source.weight}:${source.italic ? 1 : 0}`, () => Promise.resolve(source))
			} else if ((source.fsType & 0x0202) !== 0) {
				// Restricted or bitmap-only: never embedded again, drawn with the substitute (OS/2 fsType).
				face = await addFace(`bundled:${source.substitute}:${source.weight}:${source.italic ? 1 : 0}`, () =>
					Promise.resolve({ kind: "bundled", family: source.substitute, weight: source.weight, italic: source.italic })
				)
			} else {
				face = await addFace(`embedded:${source.key}`, async () => ({
					kind: "embedded",
					key: source.key,
					bytes: await source.read(MAX_EMBEDDED_FACE),
					fsType: source.fsType,
					weight: source.weight,
					italic: source.italic,
					substitute: source.substitute
				}))
			}
		}

		const effect = info?.effect
		const emphasis = info?.emphasis
		// Word text effects: the fill and outline drawn, the glow, shadow and reflection left out (reported).
		const { effects: lostEffects, ...drawn } = textEffects.fields(run?.textEffects)
		const symbolFont =
			request !== undefined && faces[face]?.kind === "bundled" && symbolTable(request.family) !== undefined
				? request.family
				: undefined

		styles.push({
			face,
			bold: request?.bold ?? font.weight >= 700,
			italic: request?.italic ?? font.italic,
			slot,
			language:
				run === undefined ? undefined : slot === "eastAsia" ? run.lang.eastAsia : slot === "cs" ? run.lang.bidi : run.lang.latin,
			size: style.size * font.scale,
			color: textColor(info),
			letterSpacing: table.letterSpacing[id] ?? 0,
			scaleX: table.scaleX[id] ?? 1,
			shift: table.shift[id] ?? 0,
			fit: font.source === "local" ? "scale" : "spread",
			...(symbolFont === undefined ? {} : { symbolFont }),
			...drawn,
			...(lostEffects === undefined ? {} : { lostEffects: true as const }),
			...(effect === undefined || effect === RunEffect.NONE ? {} : { effect }),
			...(emphasis === undefined || emphasis === Emphasis.NONE
				? {}
				: {
						emphasis,
						// The middle of the room the line keeps for the marks, over the ascent or under the descent.
						markY:
							emphasis === Emphasis.UNDER_DOT
								? (table.descent[id] ?? 0) + (table.markBelow[id] ?? 0) / 2
								: -((table.ascent[id] ?? 0) + (table.markAbove[id] ?? 0) / 2)
					})
		})
	}

	return { styles, faces, textEffects }
}

// The paragraph item and part a source names, or undefined for generated text.
function sourceParagraph(
	model: DocxModel,
	page: PageDisplayList,
	source: number
): { part: StoryPart; partIndex: number; item: number } | undefined {
	const at = source * SOURCE_INTS
	const story = page.sourceInts[at + SourceInt.STORY] ?? -1
	const item = page.sourceInts[at + SourceInt.ITEM] ?? -1
	const own = page.sourceParts[source] ?? -1
	const partIndex = own >= 0 ? own : (model.stories[story]?.part ?? -1)
	const part = model.parts[partIndex]

	if (part === undefined || item < 0 || part.kinds[item] !== Item.Paragraph) return undefined

	return { part, partIndex, item }
}

// The items of `kind` under a table or row, through wrappers (w:sdt, w:customXml) but not into nested tables.
function childrenOf(part: StoryPart, parent: number, kind: number): number[] {
	const out: number[] = []
	const visit = (at: number): void => {
		for (let child = part.firstChild(at); child >= 0; child = part.nextSibling(child)) {
			const childKind = part.kinds[child]

			if (childKind === kind) out.push(child)
			else if (childKind === Item.Sdt || childKind === Item.CustomXml) visit(child)
		}
	}

	visit(parent)

	return out
}

// A table as the structure tree tags it: per row, its cells as grid columns (what w:gridBefore and w:gridAfter
// skip, and what a row narrower than the widest leaves, as cells of their own), each with its span (w:gridSpan)
// and the rows of its vertical merge (w:vMerge), and where each cell item sits among them.
interface TableShape {
	// By row and cell (refs).
	readonly rows: ReadonlyMap<number, number>
	readonly columns: readonly DocxPdfColumn[][]
	readonly cells: ReadonlyMap<number, number>
	readonly headers: readonly boolean[]
}

// Tables laid out with the rows of their own part.
const tableShapes = new WeakMap<StoryPart, Map<number, TableShape>>()

function tableShape(context: RoleContext, part: StoryPart, table: number): TableShape {
	const key = ref(part.index, table)
	const edited = context.edits?.rows?.get(key)
	let shapes = edited === undefined ? tableShapes.get(part) : context.shapes

	if (shapes === undefined) {
		shapes = new Map()
		tableShapes.set(part, shapes)
	}

	let shape = shapes.get(key)

	if (shape === undefined) {
		shape = shapeOf(edited === undefined ? sourceRows(part, table) : editedRows(context.model, edited), context.store)
		shapes.set(key, shape)
	}

	return shape
}

interface TableRow {
	readonly part: StoryPart
	readonly item: number
}

function sourceRows(part: StoryPart, table: number): TableRow[] {
	return childrenOf(part, table, Item.Row).map(item => ({ part, item }))
}

// The rows of a table whose rows changed (LayoutEdits.rows), those not placed left out.
function editedRows(model: DocxModel, refs: Float64Array): TableRow[] {
	const out: TableRow[] = []

	for (const value of refs) {
		const part = Number.isNaN(value) ? undefined : model.parts[refPart(value)]

		if (part !== undefined) out.push({ part, item: refItem(value) })
	}

	return out
}

function shapeOf(tableRows: readonly TableRow[], store: PropsStore): TableShape {
	const rows = new Map<number, number>()
	const cells = new Map<number, number>()
	const columns: DocxPdfColumn[][] = []
	const headers: boolean[] = []
	let width = 0
	const starts: { column: number; grid: number; merge: "restart" | "continue" | undefined }[][] = []

	for (const { part, item: row } of tableRows) {
		const index = rows.size
		const trPr = part.rows.trPr[part.aux[row] ?? -1] ?? -1
		const rowProps = trPr >= 0 ? store.rowLook(part.document, trPr) : undefined
		const before = Math.max(0, rowProps?.gridBefore ?? 0)
		const after = Math.max(0, rowProps?.gridAfter ?? 0)
		const own: DocxPdfColumn[] = []
		const placed: { column: number; grid: number; merge: "restart" | "continue" | undefined }[] = []
		let grid = 0

		rows.set(ref(part.index, row), index)
		headers.push(rowProps?.header === true)

		if (before > 0) {
			own.push({ span: before, top: index, end: index })
			grid += before
		}

		for (const cell of childrenOf(part, row, Item.Cell)) {
			const tcPr = part.cells.tcPr[part.aux[cell] ?? -1] ?? -1
			const props = tcPr >= 0 ? store.cellLook(part.document, tcPr) : undefined
			const span = Math.max(1, props?.gridSpan ?? 1)

			cells.set(ref(part.index, cell), own.length)
			placed.push({ column: own.length, grid, merge: props?.vMerge })
			own.push({ span, top: index, end: index })
			grid += span
		}

		if (after > 0) own.push({ span: after, top: index, end: index })

		width = Math.max(
			width,
			own.reduce((sum, column) => sum + column.span, 0)
		)
		columns.push(own)
		starts.push(placed)
	}

	// Vertical merges: a continuing cell belongs to the merge started above it in its grid column; the merge's
	// first cell spans down to its last continuing one.
	let running = new Map<number, { top: number; column: number }>()
	const ends = new Map<string, number>()
	// Each merged cell's merge, by the first cell's "row:column".
	const heads = new Map<string, string>()

	starts.forEach((placed, index) => {
		const next = new Map<number, { top: number; column: number }>()

		for (const { column, grid, merge } of placed) {
			const above = merge === "continue" ? running.get(grid) : undefined
			const head = above ?? { top: index, column }

			if (merge === "restart" || above !== undefined) next.set(grid, head)
			if (above !== undefined) ends.set(`${head.top}:${head.column}`, index)

			const own = columns[index]
			const cell = own?.[column]

			if (own !== undefined && cell !== undefined) own[column] = { ...cell, top: head.top }

			heads.set(`${index}:${column}`, `${head.top}:${head.column}`)
		}

		running = next
	})

	columns.forEach((own, index) => {
		own.forEach((cell, k) => {
			const end = ends.get(heads.get(`${index}:${k}`) ?? "")

			if (end !== undefined) own[k] = { ...cell, end }
		})
	})

	columns.forEach((own, index) => {
		const missing = width - own.reduce((sum, column) => sum + column.span, 0)

		if (missing > 0) own.push({ span: missing, top: index, end: index })
	})

	return { rows, columns, cells, headers }
}

// The table cells around a paragraph, outermost first. An edited block is laid out from an overlay part without what
// surrounds it: from its top the climb goes on around the source block it stands for.
function cellsOf(context: RoleContext, paragraphPart: StoryPart, paragraph: number): DocxPdfCell[] {
	const out: DocxPdfCell[] = []
	const { model, edits } = context
	let part = paragraphPart
	// The item of `part` the climb began at, inside the block that stands for a source block (if any).
	let from = paragraph
	const enter = (source: number): number => {
		const next = source < 0 ? undefined : model.parts[refPart(source)]

		if (next === undefined) return -1

		part = next
		from = refItem(source)

		return part.parent(from)
	}

	for (let at = part.parent(from); ; at = part.parent(at)) {
		if (at < 0) {
			at = enter(edits?.sourceBlock?.(part.index, from) ?? -1)

			if (at < 0) break
		}

		if (part.kinds[at] !== Item.Cell) continue

		let row = part.parent(at)

		while (row >= 0 && part.kinds[row] !== Item.Row) row = part.parent(row)

		let table = row < 0 ? -1 : part.parent(row)

		while (table >= 0 && part.kinds[table] !== Item.Table) table = part.parent(table)

		if (row < 0 || table < 0) continue

		const rowRef = ref(part.index, row)
		const cellRef = ref(part.index, at)
		// A row written again stands for its table itself (the overlay's own table only wraps it).
		const source = edits?.sourceBlock?.(part.index, row) ?? -1

		if (source >= 0 && source !== (edits?.sourceBlock?.(part.index, table) ?? -1)) {
			enter(source)
			table = from
		}

		const shape = tableShape(context, part, table)
		const index = shape.rows.get(rowRef) ?? 0

		out.push({
			table: ref(part.index, table),
			row: index,
			cell: shape.cells.get(cellRef) ?? 0,
			header: shape.headers[index] === true,
			columns: shape.columns[index] ?? []
		})
		at = table
	}

	return out.reverse()
}

interface RoleContext {
	readonly model: DocxModel
	readonly resolver: PropertyResolver
	readonly store: PropsStore
	readonly edits: DocxPdfLive["edits"]
	// Tables whose rows edits changed, for one reading of the pages (the next edit gives them other rows).
	readonly shapes: Map<number, TableShape>
}

function roleOf(context: RoleContext, page: PageDisplayList, source: number): { role: DocxPdfRole; key: string } {
	const region = page.sourceInts[source * SOURCE_INTS + SourceInt.REGION] ?? 0

	if (region === Region.HEADER || region === Region.FOOTER) {
		return {
			role: { kind: "artifact", level: 0, list: -1, cells: [], artifact: region === Region.HEADER ? "Header" : "Footer" },
			key: ""
		}
	}

	if (region === Region.LINE_NUMBER || region === Region.GENERATED)
		return { role: { kind: "artifact", level: 0, list: -1, cells: [] }, key: "" }

	const found = sourceParagraph(context.model, page, source)

	if (found === undefined) return { role: { kind: "paragraph", level: 0, list: -1, cells: [] }, key: "" }

	const { part, partIndex, item } = found
	const row = part.paragraphRow(item)
	const pPr = row < 0 ? -1 : (part.paragraphs.pPr[row] ?? -1)
	const props = context.resolver.paragraph(context.store.paragraphLook(part.document, pPr)).props
	const cells = cellsOf(context, part, item)
	const outline = props.outlineLevel
	const key = `${partIndex}:${item}`

	if (region === Region.BODY && outline !== undefined && outline >= 0 && outline < 9) {
		return { role: { kind: "heading", level: outline + 1, list: -1, cells }, key }
	}

	if (props.numbering !== undefined && props.numbering.numId > 0) {
		return { role: { kind: "listItem", level: 0, list: props.numbering.numId, cells }, key }
	}

	return { role: { kind: "paragraph", level: 0, list: -1, cells }, key }
}

function copied<T extends Float32Array | Int32Array>(array: T, copy: boolean): T {
	return (copy ? array.slice() : array) as T
}

// The top of line `line` on the page, drawn through turn `turn` (-1 for none).
function lineTop(page: PageDisplayList, line: number, turn: number): number {
	const { lineFloats } = page.text
	const f = line * LINE_FLOATS
	const top = lineFloats[f + LineFloat.TOP] ?? 0

	if (turn < 0) return top

	return turnRect(
		turnMatrixAt(page.turnFloats, page.turnInts, turn),
		lineFloats[f + LineFloat.X] ?? 0,
		top,
		lineFloats[f + LineFloat.WIDTH] ?? 0,
		lineFloats[f + LineFloat.HEIGHT] ?? 0,
		{ x: 0, y: 0, width: 0, height: 0 }
	).y
}

// The page's objects (pageObjects(), as the renderer's pages have them) with the turn each is drawn through.
function objectsOf(
	layout: DocumentLayout,
	page: PageDisplayList
): { count: number; floats: Float32Array; ints: Int32Array; turns: Int32Array | undefined } {
	const { count, floats, ints, lines } = pageObjects(page, layout.objects)

	return { count, floats, ints, turns: objectTurnsOf(page.turnCount, page.turnInts, page.text.lineCount, page.objectCount, lines) }
}

// The renderer's object data as the painter takes it (core/drawingml/pdf.ts reads its lists as arrays).
function pdfObject(object: DocxObjectData): DocxPdfObject {
	if (object.kind !== "drawing") return object

	const { effects, lostEffects, approximated, ...rest } = object
	const { clips, shadows, elementEffects, itemEffects, ...drawing } = object.drawing
	// Shadows (the items' and those drawn around the drawing or a grouped element) and the other effects are not
	// painted, nor are those the screen leaves out.
	const undrawn =
		shadows.length > 0 ||
		(effects?.length ?? 0) > 0 ||
		(lostEffects ?? 0) > 0 ||
		(itemEffects !== undefined && (elementEffects?.length ?? 0) > 0)

	return {
		...rest,
		...(undrawn ? { effects: true as const } : {}),
		...((approximated?.length ?? 0) > 0 ? { approximated: true as const } : {}),
		drawing: {
			...drawing,
			paints: [...drawing.paints],
			strokes: [...drawing.strokes],
			images: [...drawing.images],
			texts: [...drawing.texts],
			...(clips === undefined ? {} : { clips: [...clips] })
		}
	}
}

function drawingImages(object: DocxPdfObject): string[] {
	if (object.kind !== "drawing") return []

	return object.drawing.images.flatMap(image =>
		image.partName !== undefined && IMAGE_FORMATS.has(image.format) && image.handling !== "placeholder" && image.handling !== "metafile"
			? [image.partName]
			: []
	)
}

// How often the pages are read again for a layout that moved meanwhile; the last time in one go.
const ATTEMPTS = 4

export async function docxPdfSnapshot(live: DocxPdfLive, options: DocxPdfSnapshotOptions): Promise<DocxPdfDocument> {
	const release = live.edits?.holdCompaction?.()

	try {
		return await settledDocument(live, options)
	} finally {
		release?.()
	}
}

async function settledDocument(live: DocxPdfLive, options: DocxPdfSnapshotOptions): Promise<DocxPdfDocument> {
	const { layout } = live
	const clock = options.slicing === undefined ? undefined : sliceClock(options.slicing)

	for (let attempt = 1; ; attempt++) {
		const last = attempt === ATTEMPTS

		await upToDate(live, options.signal)

		if (layout.cancelled || (last && !layout.final)) throw new DocxPdfSnapshotError("The document is not laid out")
		if (!layout.final) continue

		// An edit during a pause lays the live pages out again in place: what was read before no longer goes with what
		// is read after. A final layout says nothing until then, but counts edited headers and footers apart (evicting
		// and restoring pages is not announced).
		const revision = layout.storyRevision
		let moved = false
		const unsubscribe = layout.subscribe(() => {
			moved = true
		})

		try {
			const document = await readDocument(live, options, clock, last ? undefined : () => moved || layout.storyRevision !== revision)

			if (document !== undefined) return document
		} finally {
			unsubscribe()
		}
	}
}

// Waits for the layout to be final (for as long as it is suspended, or until the abort).
async function upToDate(live: DocxPdfLive, signal: { readonly aborted: boolean } | undefined): Promise<void> {
	const { layout } = live

	checkAbort(signal)

	try {
		await raceSignal(live.settle?.() ?? layout.done, signal)

		// A run waiting for fonts, or one begun meanwhile.
		if (!layout.final && !layout.cancelled) await raceSignal(layout.continue(), signal)
	} finally {
		checkAbort(signal)
	}
}

// What the pages show, read in one state of the layout.
interface ReadPages {
	readonly pages: DocxPdfPage[]
	readonly links: readonly DocxPdfLinkTarget[]
	readonly objectIds: readonly number[]
	readonly outline: readonly DocxPdfOutlineEntry[]
	readonly destinations: ReadonlyMap<string, PageStart>
	readonly markup: DocxPdfMarkup | undefined
	readonly pageColor: string
}

interface PageStart {
	readonly page: number
	readonly y: number
}

// The document as the layout has it, or undefined once `moved` says that changed. Without `moved` the pages and the
// objects on them are read without giving the host a turn: an edit drops the overlay part it writes again, with the
// objects there. The styles the pages name by id stay as they are.
async function readDocument(
	live: DocxPdfLive,
	options: DocxPdfSnapshotOptions,
	clock: SliceClock | undefined,
	moved: (() => boolean) | undefined
): Promise<DocxPdfDocument | undefined> {
	const { model, layout, fonts, resolver } = live
	const signal = options.signal
	const turns = moved === undefined ? undefined : clock
	const read = await readPages(live, options, turns, moved)

	checkAbort(signal)

	if (read === undefined) return undefined

	const { pages, links, outline, destinations, markup, pageColor } = read
	const comments = markup?.comments ?? []
	const objects = new Map<number, DocxPdfObject>()
	const ids = read.objectIds
	// Sliced, the objects are asked for a few at a time: building them may never give the host a turn on its own.
	const step = turns === undefined ? ids.length : OBJECT_CHUNK

	for (let at = 0; at < ids.length; at += step) {
		// The last page gave the host its turn already.
		if (at > 0 && turns?.due === true) await turns.pause()

		for (const object of await live.objects(ids.slice(at, at + step))) objects.set(object.id, pdfObject(object))

		checkAbort(signal)

		if (moved?.() === true) return undefined
	}

	const { styles, faces, textEffects } = await stylesOf(layout, fonts, signal)

	checkAbort(signal)

	if (moved?.() === true) return undefined

	// The pictures are read as the painter reaches their pages (writeDocxPdf), not all held at once.
	const mediaPages = new Map<string, [number, number]>()

	for (let index = 0; index < pages.length; index++) {
		const page = pages[index]

		if (page === undefined) continue

		for (let o = 0; o < page.objectCount; o++) {
			const object = objects.get(page.objectInts[o * OBJECT_INTS] ?? -1)

			if (object === undefined) continue

			for (const part of drawingImages(object)) {
				const range = mediaPages.get(part)

				if (range === undefined) mediaPages.set(part, [index, index])
				else range[1] = index
			}
		}
	}

	// The document defaults' language, else the one its theme fonts are picked for (w:themeFontLang, §17.15.1.88).
	const defaults = resolver.run(resolver.paragraph({}), {}).lang
	const theme = model.settings.themeFontLanguages
	const lang = [defaults.latin, defaults.eastAsia, defaults.bidi, theme?.latin, theme?.eastAsia, theme?.bidi]
		.map(pdfLanguage)
		.find(value => value !== undefined)
	const core = await coreProperties(model.package.opc)

	return {
		pages,
		...(pageColor === "" ? {} : { pageColor }),
		styles,
		faces,
		decorations: layout.decorations.slice(),
		links,
		objects,
		media: new Map(),
		mediaPages,
		readMedia: bytesReader(live.media),
		destinations,
		outline,
		lang,
		title: core.title ?? options.title,
		properties: { author: core.author, subject: core.subject, keywords: core.keywords },
		...(textEffects.paints.length === 0 ? {} : { paints: textEffects.paints, strokes: textEffects.strokes }),
		...(comments.length === 0 ? {} : { comments }),
		...(live.markup === undefined || markup === undefined || markup.bars.size === 0 ? {} : { changeBarColor: live.markup.barColor })
	}
}

// The pages with what they hold, or undefined once `moved` (after a turn `clock` gave the host).
async function readPages(
	live: DocxPdfLive,
	options: DocxPdfSnapshotOptions,
	clock: SliceClock | undefined,
	moved: (() => boolean) | undefined
): Promise<ReadPages | undefined> {
	const { model, layout, resolver, store, view, edits } = live
	const signal = options.signal
	const copy = options.copy === true
	const links: DocxPdfLinkTarget[] = []
	const linkKeys = new Map<string, number>()
	const linkIndex = (target: DocxPdfLinkTarget): number => {
		const key = target.kind === "external" ? `e${target.href}` : `i${target.anchor}`
		let index = linkKeys.get(key)

		if (index === undefined) {
			index = links.length
			links.push(target)
			linkKeys.set(key, index)
		}

		return index
	}
	const roleContext: RoleContext = { model, resolver, store, edits, shapes: new Map() }
	const pages: DocxPdfPage[] = []
	const objectIds = new Set<number>()
	const outline: DocxPdfOutlineEntry[] = []
	const headingsSeen = new Set<string>()
	// Where each paragraph starts ("part:item" of its first line), for bookmarks.
	const starts = new Map<string, PageStart>()
	const markupReader = live.markup
	// The pages the markup is placed on.
	const markupPages: PageDisplayList[] | undefined = markupReader?.kind === "pages" ? [] : undefined

	// Evicted pages laid out again a few at a time, each copied below and let go.
	for (const page of layout.shownPages()) {
		checkAbort(signal)
		markupPages?.push(page)

		const roles: DocxPdfRole[] = []
		const keys: string[] = []
		const linkInts: number[] = []

		for (let source = 0; source < page.sourceCount; source++) {
			const { role, key } = roleOf(roleContext, page, source)

			roles.push(role)
			keys.push(key)

			const found = sourceParagraph(model, page, source)

			if (found === undefined) continue

			const text = page.sourceTexts[source] ?? ""

			for (const range of paragraphLinks(found.part, found.item, text, view, sourceLinkMap(page, source))) {
				const target: DocxPdfLinkTarget =
					range.target.kind === "external"
						? { kind: "external", href: range.target.href }
						: { kind: "internal", anchor: range.target.anchor }

				linkInts.push(source, range.start, range.end, linkIndex(target))
			}
		}

		const text = page.text
		const lineTurns = turnsOf(page.turnCount, page.turnInts, text.lineCount, TurnInt.LINE_FROM)

		for (let line = 0; line < text.lineCount; line++) {
			const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1
			const key = keys[source] ?? ""

			if (key === "") continue

			const turn = lineTurns?.[line] ?? -1

			if (!starts.has(key)) starts.set(key, { page: page.index, y: lineTop(page, line, turn) })

			const role = roles[source]

			if (role?.kind === "heading" && !headingsSeen.has(key)) {
				headingsSeen.add(key)

				const title = (page.sourceTexts[source] ?? "").replace(/\s+/g, " ").trim()

				if (title.length > 0) outline.push({ title, level: role.level, page: page.index, y: lineTop(page, line, turn) })
			}
		}

		const objects = objectsOf(layout, page)

		for (let o = 0; o < objects.count; o++) objectIds.add(objects.ints[o * OBJECT_INTS] ?? -1)

		pages.push({
			index: page.index,
			width: page.width,
			height: page.height,
			lineCount: text.lineCount,
			fragmentCount: text.fragmentCount,
			decorationCount: text.decorationCount,
			lineFloats: copied(text.lineFloats, copy),
			lineInts: copied(text.lineInts, copy),
			fragmentFloats: copied(text.fragmentFloats, copy),
			fragmentInts: copied(text.fragmentInts, copy),
			decorationFloats: copied(text.decorationFloats, copy),
			decorationInts: copied(text.decorationInts, copy),
			graphicCount: page.graphicCount,
			graphicFloats: copied(page.graphicFloats, copy),
			graphicInts: copied(page.graphicInts, copy),
			objectCount: objects.count,
			objectFloats: objects.floats,
			objectInts: objects.ints,
			sourceCount: page.sourceCount,
			sourceInts: copied(page.sourceInts, copy),
			sourceTexts: page.sourceTexts,
			...(page.sourceOwners.some(owner => owner >= 0) ? { sourceOwners: copied(page.sourceOwners, copy) } : {}),
			linkCount: linkInts.length / PDF_LINK_INTS,
			linkInts: Int32Array.from(linkInts),
			clipCount: page.clipCount,
			clipFloats: copied(page.clipFloats, copy),
			clipInts: copied(page.clipInts, copy),
			...(objects.turns === undefined
				? {}
				: {
						turnCount: page.turnCount,
						turnFloats: copied(page.turnFloats, copy),
						turnInts: copied(page.turnInts, copy),
						objectTurns: objects.turns
					}),
			roles,
			keys
		})

		if (clock?.due === true) await clock.pause()
		if (moved?.() === true) return undefined
	}

	objectIds.delete(-1)

	const markup =
		markupReader === undefined ? undefined : markupReader.kind === "pages" ? markupReader.read(markupPages ?? []) : markupReader.read()

	if (markup !== undefined && markup.bars.size > 0) {
		for (let index = 0; index < pages.length; index++) {
			const page = pages[index]
			const bars = page === undefined ? undefined : markup.bars.get(page.index)

			if (page !== undefined && bars !== undefined && bars.length > 0) pages[index] = { ...page, changeBars: bars }
		}
	}

	const destinations = destinationsOf(model, starts, edits)

	return {
		pages,
		links: linkedAsSpelled(links, destinations),
		objectIds: [...objectIds],
		outline,
		destinations,
		markup,
		pageColor: layout.pageColor()
	}
}

// Where each bookmark's paragraph starts, for those laid out: of several of one name the first on a page (an edited
// paragraph's in the overlay part it is laid out from).
function destinationsOf(model: DocxModel, starts: ReadonlyMap<string, PageStart>, edits: DocxPdfLive["edits"]): Map<string, PageStart> {
	const out = new Map<string, PageStart>()
	const between: (readonly [name: string, place: BookmarkPlace, part: StoryPart])[] = []

	for (const [name, place] of bookmarkPlaces(model)) {
		const part = model.parts[place.part]

		if (part === undefined || out.has(name)) continue

		const start = starts.get(`${place.part}:${bookmarkParagraph(part, place.item)}`)

		if (start !== undefined) out.set(name, start)
		else between.push([name, place, part])
	}

	const replaced = between.length === 0 ? starts : replacedStarts(starts, edits)

	// Between blocks, and the next paragraph is edited or not laid out.
	for (const [name, place, part] of between) {
		if (out.has(name) || paragraphOf(part, place.item) >= 0) continue

		const startOf = (item: number): PageStart | undefined => {
			const key = `${place.part}:${item}`

			return starts.get(key) ?? replaced.get(key)
		}
		// Of a paragraph after the bookmark or a table around it: rows written again start there for the table alone.
		const aroundOf = (paragraph: number): PageStart | undefined => {
			let first: PageStart | undefined

			for (let at = paragraph; at > place.item; at = part.parent(at)) first = firstStart(first, startOf(at))

			return first
		}
		const next = aroundOf(bookmarkParagraph(part, place.item, paragraph => aroundOf(paragraph) !== undefined))
		const nearest = bookmarkParagraph(part, place.item, paragraph => startOf(paragraph) !== undefined)
		const start = next === undefined || nearest > place.item ? firstStart(next, startOf(nearest)) : next

		if (start !== undefined) out.set(name, start)
	}

	return out
}

function firstStart(a: PageStart | undefined, b: PageStart | undefined): PageStart | undefined {
	if (a === undefined || b === undefined) return a ?? b

	return a.page < b.page || (a.page === b.page && a.y <= b.y) ? a : b
}

// Where the source blocks edited ones stand for start (a table, where the first of its rows written again does).
function replacedStarts(starts: ReadonlyMap<string, PageStart>, edits: DocxPdfLive["edits"]): ReadonlyMap<string, PageStart> {
	const out = new Map<string, PageStart>()

	if (edits?.sourceBlock === undefined) return out

	for (const [key, start] of starts) {
		const at = key.indexOf(":")
		let source = edits.sourceBlock(Number(key.slice(0, at)), Number(key.slice(at + 1)))

		// A paragraph edited in a row written again stands for that row's, and the row for the table.
		while (source >= 0) {
			const sourceKey = `${refPart(source)}:${refItem(source)}`

			if (!out.has(sourceKey)) out.set(sourceKey, start)

			source = edits.sourceBlock(refPart(source), refItem(source))
		}
	}

	return out
}

// The links with their bookmarks named as the destinations are.
function linkedAsSpelled(links: readonly DocxPdfLinkTarget[], destinations: ReadonlyMap<string, PageStart>): DocxPdfLinkTarget[] {
	const spelling = bookmarkSpelling(destinations.keys())

	return links.map(link =>
		link.kind === "internal" && link.anchor !== "_top" ? { kind: "internal", anchor: spelling(link.anchor) ?? link.anchor } : link
	)
}

// The snapshot's picture reader: it outlives the snapshot's build (the painter reads as it goes), so it closes over
// the live source's reader alone, built here and not inside docxPdfSnapshot, whose closures share one context that
// holds the live layout and model.
function bytesReader(read: DocxPdfLive["media"]): (partName: string) => Promise<Uint8Array | null> {
	return async partName => (await read(partName))?.bytes ?? null
}

// The buffers a snapshot built with `copy` can transfer (its pages' arrays are its own).
export function snapshotTransfer(doc: DocxPdfDocument): ArrayBuffer[] {
	const out = new Set<ArrayBuffer>()
	const add = (array: ArrayBufferView): void => {
		if (array.buffer instanceof ArrayBuffer && array.byteLength > 0) out.add(array.buffer)
	}

	for (const page of doc.pages) {
		for (const array of [
			page.lineFloats,
			page.lineInts,
			page.fragmentFloats,
			page.fragmentInts,
			page.decorationFloats,
			page.decorationInts,
			page.graphicFloats,
			page.graphicInts,
			page.objectFloats,
			page.objectInts,
			page.sourceInts,
			page.linkInts,
			page.clipFloats,
			page.clipInts,
			page.turnFloats,
			page.turnInts,
			page.objectTurns,
			page.changeBars
		])
			if (array !== undefined) add(array)
	}

	return [...out]
}
