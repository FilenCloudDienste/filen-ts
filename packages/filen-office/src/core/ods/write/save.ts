import { appendAll } from "../../arrays"
import { nativeDeflate, nativeDeflateChunks } from "../../docx/write/zip"
import { bytesSource, memorySink, planZip, writeZip, type ByteChunks, type PartChange } from "../../opc/index"
import type { InflateHook } from "../../opc/zipReader"
import { SliceClock, sliceClock, type Slicing } from "../../slicing"
import type { XlsxDocument } from "../../xlsx/edit/document"
import { encodeUtf8, utf8Part } from "../../xml/index"
import { withManifestEntries, withoutManifestEntries } from "../../odp/write/manifestPrune"
import { NULL_DATE_1899, NULL_DATE_1904 } from "../read/values"
import { odsSource, type OdsSource } from "../source"
import { verifyOds } from "../verify"
import { CellRefused } from "./cells"
import { ANONYMOUS_RANGE, ContentRefused, ContentWriter, openingTag, type ContentPlan, type EditedRange } from "./content"
import { editedRange, movedRange, movedSources } from "./ranges"
import { StreamError } from "./stream"
import { OdsStyleWriter, StyleRefused, StyleUnplanned } from "./styles"
import { ChartRefused, writeOdsCharts } from "../charts/write"
import { DrawingRefused, writeOdsDrawings } from "../drawings/write"
import { currentSection, LinksRefused, sectionText, sheetFeatures, type SheetFeatures } from "./features"
import { conditionsPlan } from "./conditions"
import { withCommonStyles } from "./commonStyles"
import { ValidationRefused } from "./validations"
import { FilterRefused, filterRange } from "./filters"
import type { NewTable } from "./table"
import { NameRefused, namesPlan, scopeSheetName } from "./names"
import { proveSpan } from "./span"
import { hasMarkedRows } from "./sheet"
import { shifterOf, type UnheldItem } from "../unheld"
import { OdsSheet, sourceTableOf } from "../workbook"
import { SHEET_MAX_ROWS } from "../../sheet/protocol"
import { emptySettings, sameView, writeSettings, type SheetViewState } from "./settings"

// The OpenDocument save: content.xml streamed through the splice writer (ContentWriter), every other entry copied
// as its compressed bytes, then the whole file read back by the reader and compared with the session's model
// (verify.ts). It never throws: what it cannot write comes back as a refusal with its reason, and the session stays
// dirty.

export type OdsSaveResult =
	| { readonly ok: true; readonly bytes: Uint8Array; readonly changedParts: readonly string[] }
	| { readonly ok: false; readonly reason: "write" | "verify" | "unsupported"; readonly message: string }

export interface OdsSaveOptions {
	readonly slicing?: Slicing
	readonly signal?: { readonly aborted: boolean }
	readonly inflate?: InflateHook
	// Nothing was edited: the source as it is.
	readonly untouched?: boolean
	// What new tables hold beyond the model, by sheet (a conversion's page setup and conditional formats).
	readonly newTables?: ReadonlyMap<number, NewTable>
}

const CONTENT = "content.xml"

// The autoFilters an edit changed (or a rename or a moved row or column moved): each as its database range now. `kept`
// takes the ranges the write leaves without their filter.
function filterPlan(document: XlsxDocument, source: OdsSource): Required<ContentPlan>["filters"] & { readonly kept: UnheldItem[] } {
	const replaced = new Map<string, ((element: string) => EditedRange) | null>()
	const added: string[] = []
	const kept: UnheldItem[] = []
	const workbook = document.workbook
	const shifter = shifterOf(workbook, source.tables)

	workbook.sheets.forEach((entry, position) => {
		const model = entry.model

		if (model === null || entry.kind !== "worksheet") return

		const own = sourceTableOf(source, entry)
		const current = currentSection(workbook, model, "autoFilter")
		const moved = model instanceof OdsSheet && (!model.rowAxis.identity || !model.colAxis.identity)

		const filtered = own !== null && sectionText(own.sections, "autoFilter") !== ""

		if (current === null && own !== null && own.name === entry.name && !moved) {
			if (filtered && shifter.changed) replaced.set(own.name, element => ({ range: movedSources(element, shifter), added: null }))

			return
		}

		const markup = current ?? sectionText(model.sections, "autoFilter")
		const now = filterRange(markup, entry.name, `${ANONYMOUS_RANGE}${String(position)}`)

		if (filtered && model instanceof OdsSheet) {
			// The source's section declares its namespace, one written for a filter turned on does not.
			const fresh = !openingTag(markup).includes(" xmlns=")
			const edit = { table: own, model, sheet: entry.name, now, fresh, shifter }

			replaced.set(own.name, element => editedRange(element, edit, kept))
		} else if (now !== null) added.push(now)
	})

	// A deleted sheet's filter goes with it.
	const left = new Set(workbook.sheets.map(entry => sourceTableOf(source, entry)))

	for (const table of source.tables)
		if (!left.has(table) && sectionText(table.sections, "autoFilter") !== "") replaced.set(table.name, null)

	return { replaced, added, moved: movedRange, kept }
}

const SETTINGS = "settings.xml"

// settings.xml where a sheet's view, the active sheet, the headers shown or the calculation mode changed (renamed sheets keep theirs), null
// when it stays.
async function settingsChange(document: XlsxDocument, source: OdsSource): Promise<{ bytes: Uint8Array; fresh: boolean } | null> {
	const entry = source.odf.archive.get(SETTINGS)

	const sheets: SheetViewState[] = []
	let renamed = false

	for (const sheet of document.workbook.sheets) {
		const model = sheet.model

		if (model === null || sheet.kind !== "worksheet") continue

		const own = sourceTableOf(source, sheet) ?? undefined

		if (own !== undefined && own.name !== sheet.name) renamed = true

		sheets.push({
			name: sheet.name,
			sourceName: own?.name,
			view: model.view,
			changed: own === undefined || !sameView(model.view, own.view)
		})
	}

	const activeId = document.activeSheet()
	const active = document.workbook.sheets.find(sheet => sheet.id === activeId)
	const sourceActive = source.tables[source.activeTab]
	// The sheet the written file opens on if ActiveTable stays: the one it names, else the first (sheets moved, added or
	// renamed change which that is).
	const stated = source.settings.activeTable
	const readBack = document.workbook.sheets.find(sheet => stated !== undefined && sheet.name === stated) ?? document.workbook.sheets[0]
	const activeChanged = active?.id !== sourceActive?.id || active?.name !== sourceActive?.name || readBack?.id !== sourceActive?.id

	// LibreOffice's AutoCalculate, where the calculation mode changed.
	const autoCalculate = document.workbook.calc.mode !== "manual"
	const calculation = autoCalculate === source.settings.autoCalculate ? undefined : autoCalculate
	// LibreOffice's row and column headers, one setting for every sheet (view.show keeps the sheets' alike): the active
	// sheet's, where it changed.
	const shownHeadings = active?.model?.view.headings ?? source.settings.headings
	const headings = shownHeadings === source.settings.headings ? undefined : shownHeadings

	if (!activeChanged && !renamed && calculation === undefined && headings === undefined && sheets.every(sheet => !sheet.changed))
		return null

	// A package without settings.xml gets one (and its manifest entry) once a view is to be kept.
	const bytes =
		entry === undefined ? encodeUtf8(emptySettings(source.version ?? source.odf.facts.version)) : await source.odf.archive.read(entry)
	const written = writeSettings(bytes, active?.name ?? "", activeChanged || entry === undefined, sheets, calculation, headings)

	return written === null ? null : { bytes: written, fresh: entry === undefined }
}

// META-INF/manifest.xml as the save writes it (ODF 1.3 Part 2 §4.3): the files added listed (settings.xml, pictures,
// chart objects), the entries of dropped files (the preview, signatures) gone. Null when it stays as it is; undefined
// when it cannot list them.
async function manifestChange(
	source: OdsSource,
	listing: readonly { readonly path: string; readonly mediaType: string }[],
	dropped: readonly string[]
): Promise<PartChange | null | undefined> {
	const entry = source.odf.archive.get(MANIFEST)

	if (entry === undefined) return listing.length > 0 ? undefined : null

	const read = await source.odf.archive.read(entry)
	const without = withoutManifestEntries(read, dropped)
	const bytes = listing.length > 0 ? withManifestEntries(without, listing) : without

	if (bytes === undefined) return undefined

	return bytes === read ? null : { name: MANIFEST, bytes }
}

// styles.xml with the conditional formats' new styles among its common styles; undefined where it cannot hold them.
async function commonStylesChange(source: OdsSource, styles: string): Promise<PartChange | undefined> {
	const entry = source.odf.archive.get(STYLES)

	if (entry === undefined) return undefined

	const bytes = withCommonStyles(utf8Part(await source.odf.archive.read(entry)), styles)

	return bytes === null ? undefined : { name: STYLES, bytes }
}

const STYLES = "styles.xml"
const MANIFEST = "META-INF/manifest.xml"
// ODF 1.3 Part 2 §3.8: the preview shows the document as it opens; a save that rewrites it cannot redraw it, so drops it.
const THUMBNAIL = "Thumbnails/thumbnail.png"
// ODF 1.3 Part 2 §5: the package's XML signatures cover its files as read; a save that changes any drops them.
const SIGNATURES = "META-INF/documentsignatures.xml"

// The source content.xml's entry as it streams out of the archive.
function contentStream(source: OdsSource): AsyncIterable<Uint8Array> {
	return source.odf.archive.stream(source.content)
}

const CHUNK = 64 * 1024

class ContentBytes implements ByteChunks {
	private produced = 0
	private readonly writer: ContentWriter
	private readonly source: OdsSource
	private readonly clock: SliceClock | undefined

	constructor(writer: ContentWriter, source: OdsSource, clock: SliceClock | undefined) {
		this.writer = writer
		this.source = source
		this.clock = clock
	}

	// Read after the pieces were (the zip writer takes the size once they are through).
	get length(): number {
		return this.produced
	}

	// Pieces joined into chunks of CHUNK bytes at least: the deflater is fed one await per chunk, not per row.
	async *chunks(): AsyncIterable<Uint8Array> {
		const buffer = new Uint8Array(CHUNK)
		let length = 0

		for await (const piece of this.writer.write(contentStream(this.source))) {
			const bytes = typeof piece === "string" ? encodeUtf8(piece) : piece

			this.produced += bytes.length

			if (length + bytes.length > CHUNK) {
				if (length > 0) yield buffer.slice(0, length)

				length = 0
			}

			if (bytes.length >= CHUNK) yield bytes
			else {
				buffer.set(bytes, length)
				length += bytes.length
			}

			if (this.clock?.due === true) await this.clock.pause()
		}

		if (length > 0) yield buffer.slice(0, length)
	}
}

async function zip(
	source: OdsSource,
	replace: readonly PartChange[],
	clock: SliceClock | undefined,
	add: readonly PartChange[] = [],
	remove: readonly string[] = []
): Promise<Uint8Array> {
	const archive = source.odf.archive
	const plan = planZip({ entries: archive.entries, comment: archive.comment, zip64: archive.zip64 }, { replace, add, remove })
	const sink = memorySink()
	const deflate = nativeDeflate()
	const deflateChunks = nativeDeflateChunks()

	await writeZip(plan, archive, sink, {
		...(deflate !== undefined && { deflate }),
		...(deflateChunks !== undefined && { deflateChunks }),
		...(clock !== undefined && { slicing: clock })
	})

	return sink.bytes()
}

// Thrown at a slice's end once the save's signal is aborted (a close meanwhile): the rest is not worked through.
class SaveAborted extends Error {}

function abortableClock(slicing: Slicing, signal: { readonly aborted: boolean } | undefined): SliceClock {
	if (signal === undefined) return sliceClock(slicing)

	return new SliceClock({
		sliceMs: slicing.sliceMs,
		now: slicing.now,
		pause: async () => {
			if (signal.aborted) throw new SaveAborted("The save was aborted")

			await slicing.pause()

			if (signal.aborted) throw new SaveAborted("The save was aborted")
		}
	})
}

function refusalOf(error: unknown): OdsSaveResult {
	if (error instanceof SaveAborted) return { ok: false, reason: "write", message: error.message }
	if (error instanceof StyleRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof CellRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof ContentRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof ChartRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof DrawingRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof NameRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof ValidationRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof FilterRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof LinksRefused) return { ok: false, reason: "unsupported", message: error.message }
	if (error instanceof StreamError) return { ok: false, reason: "write", message: error.message }

	return { ok: false, reason: "write", message: error instanceof Error ? error.message : String(error) }
}

// Tests: the whole file's proof after the span's too, which must never accept what the whole one refuses.
export const odsProof = { whole: false }

// Whether a save can be proved by the rows and columns it wrote: the sheets as the source has them, no row moved, no
// note, link or validation changed, and nothing written past rows, columns and styles.
function spanGate(document: XlsxDocument, source: OdsSource, writer: ContentWriter): boolean {
	if (writer.spanBlocked) return false
	// A row holding formulas the model does not hold written again: the whole file's proof compares those.
	for (const tableWriter of writer.tableWriters.values()) if (tableWriter.rewroteUnheld) return false

	const sheets = document.workbook.sheets.filter(entry => entry.kind === "worksheet")

	if (sheets.length !== source.tables.length) return false

	return sheets.every((entry, index) => {
		const table = source.tables[index]
		const model = entry.model
		const tableWriter = writer.tableWriters.get(entry.id)

		// A sheet whose table the writer did not take, or whose rows it never saw or wrote although an edit marked
		// some: what the span would read back is not what was edited.
		if (table === undefined || tableWriter === undefined || model === null) return false
		if (table.rows > 0 && tableWriter.sourceRowsSeen === 0) return false
		if (tableWriter.spanRows?.length === 0 && hasMarkedRows(model)) return false
		// A changed merge or other feature on a row that was not written again.
		if (!tableWriter.featuresSpanned) return false

		const features = tableWriter.features

		return (
			table.id === entry.id &&
			table.name === entry.name &&
			(!(model instanceof OdsSheet) || (model.rowAxis.identity && model.movedFrom >= SHEET_MAX_ROWS)) &&
			features.notes === null &&
			features.links === null &&
			// A sheet with no validation, before or now (columns moving still give it a plan, empty).
			(features.validations === null ||
				(features.validations.spans.length === 0 && features.validations.fresh.length === 0 && table.validationNames.size === 0))
		)
	})
}

export async function saveOds(document: XlsxDocument, options: OdsSaveOptions = {}): Promise<OdsSaveResult> {
	const source = odsSource(document.workbook)

	if (source === undefined) return { ok: false, reason: "unsupported", message: "The workbook has no OpenDocument source" }

	try {
		const clock = options.slicing === undefined ? undefined : abortableClock(options.slicing, options.signal)

		if (options.untouched === true) return { ok: true, bytes: await zip(source, [], clock), changedParts: [] }

		// Conditional formats the model holds otherwise than the source's moved: written anew, new looks as common styles.
		const conditions = conditionsPlan(
			document,
			source,
			source.tables.every(table => table.conditionalFormats.length === 0) ? null : shifterOf(document.workbook, source.tables),
			options.newTables !== undefined
		)

		if (conditions === null) return { ok: false, reason: "unsupported", message: "A conditional format cannot be written" }

		const stylesPart = conditions.styles === "" ? null : await commonStylesChange(source, conditions.styles)

		if (stylesPart === undefined)
			return { ok: false, reason: "unsupported", message: "styles.xml cannot hold the conditional formats' styles" }

		const charts = await writeOdsCharts(document, source)
		const drawings = await writeOdsDrawings(document, source)
		const filters = filterPlan(document, source)
		const names = namesPlan(document.workbook.definedNames, source.definedNames, scopeSheetName(document))
		const features = new Map<number, SheetFeatures>()
		const taken = new Set(source.validationNames)

		for (const entry of document.workbook.sheets) {
			const model = entry.model

			if (model === null || entry.kind !== "worksheet") continue

			const own = sourceTableOf(source, entry)

			if (clock?.due === true) await clock.pause()

			const found = await sheetFeatures(document.workbook, source, model, entry.name, own, taken, clock)
			const shapes = own === null ? undefined : drawings.cells.get(own.index)

			// Cells whose shapes changed are written again, holding them as they are now.
			features.set(
				entry.id,
				shapes === undefined
					? found
					: { ...found, shapes, rows: new Set([...found.rows, ...[...shapes.keys()].map(key => Number(key.split(",")[0]))]) }
			)
		}

		// The styles planned for the rows whose tags change; where that plan misses one, planned for every row that
		// could name one.
		for (const broad of [false, true]) {
			try {
				const styles = new OdsStyleWriter(source.styles, document.styles)
				const unheld = source.unheld
				// What names cells outside the model, and conditional formats, follow the sheets' moves.
				const shifter =
					unheld.items.length === 0 && source.tables.every(table => table.conditionalFormats.length === 0)
						? null
						: shifterOf(document.workbook, source.tables)
				const moving = shifter !== null && shifter.changed ? shifter : null
				const writer = new ContentWriter({
					shifter: moving,
					source,
					document,
					styles,
					shapes: drawings.shapes,
					freshShapes: drawings.fresh,
					freshFrames: drawings.freshCells,
					features,
					filters,
					names,
					clock,
					broadStyles: broad,
					conditions: conditions.sheets,
					nullDate: document.workbook.date1904 ? NULL_DATE_1904 : NULL_DATE_1899,
					...(options.newTables !== undefined && { newTables: options.newTables })
				})
				const content = new ContentBytes(writer, source, clock)
				const others: PartChange[] = [...charts.replace, ...(stylesPart === null ? [] : [stylesPart])]
				const settings = await settingsChange(document, source)
				const added: PartChange[] = [...drawings.add]
				const fresh = settings?.fresh === true

				if (settings !== null) (fresh ? added : others).push({ name: SETTINGS, bytes: settings.bytes })

				// Apart from `others`: the rows' proof (spanGate) does not read the package's manifest or preview.
				const dropped = [THUMBNAIL, SIGNATURES].filter(name => source.odf.archive.get(name) !== undefined)
				const listing = [...(fresh ? [{ path: SETTINGS, mediaType: "text/xml" }] : []), ...drawings.manifest]
				const manifest = listing.length > 0 || dropped.length > 0 ? await manifestChange(source, listing, dropped) : null

				if (manifest === undefined) return { ok: false, reason: "unsupported", message: "The manifest cannot list the files added" }

				const listed = manifest === null ? [] : [manifest]
				let bytes = await zip(source, [{ name: CONTENT, bytes: content }, ...others, ...listed], clock, added, dropped)
				const changed: string[] = [CONTENT, ...others.map(change => change.name), ...listed.map(change => change.name)]

				// Written as it was (every edit undone): the source's entry as stored, and its preview kept when nothing else
				// changed either.
				if (!writer.changed && content.length === source.content.uncompressedSize) {
					const kept = others.length === 0 && added.length === 0

					bytes = kept ? await zip(source, [], clock) : await zip(source, [...others, ...listed], clock, added, dropped)
					changed.splice(0, changed.length, ...(kept ? [] : changed.slice(1)))
				}

				appendAll(
					changed,
					added.map(change => change.name)
				)

				if (options.signal?.aborted === true) return { ok: false, reason: "write", message: "The save was aborted" }

				// Rows and styles changed alone: the rows written are read back; else, or where that cannot tell, all of it.
				const span =
					others.length === 0 &&
					added.length === 0 &&
					moving === null &&
					spanGate(document, source, writer) &&
					(await proveSpan(document, source, writer.tableWriters, bytes, options.inflate, clock))

				if (!span || odsProof.whole) {
					const proof = await verifyOds(
						document,
						bytesSource(bytes),
						options.inflate,
						clock,
						drawings.ends,
						new Set(conditions.sheets.keys()),
						filters.kept
					)

					if (!proof.ok)
						return {
							ok: false,
							reason: "verify",
							message: span ? `The span's proof accepted what the whole file's refuses: ${proof.message}` : proof.message
						}
				}

				return { ok: true, bytes, changedParts: changed }
			} catch (error) {
				if (broad || !(error instanceof StyleUnplanned)) throw error
			}
		}

		throw new StyleUnplanned("No style plan wrote the content")
	} catch (error) {
		return refusalOf(error)
	}
}
