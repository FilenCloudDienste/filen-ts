import { appendAll, minOf } from "../../arrays"
import { BytePieces, crc32 } from "../../opc/index"
import {
	OdfNs,
	OdfPackage,
	OdfStyleResolver,
	elementName,
	oneBreak,
	parseLength,
	parseRelativeLength,
	withoutBreak,
	type OdfElement,
	type OdfPageLayout,
	type StyleScope
} from "../../odf/index"
import { masterRegionKind } from "../../odf/styles"
import { RtfAborted, jobOf, turn, type RtfJob, type RtfTurns } from "../../rtf/turns"
import type { RtfLockedBlock } from "../../rtf/write/proof"
import { Namespaces, NodeKind, decodeUtf8, encodeUtf8, parseXml, type XmlDocument } from "../../xml/index"
import { libreOfficeFormat, wordFormatSequence } from "../../docx/numbering/libreoffice"
import { levelNumberFormat } from "../../docx/numbering/numbering"
import { LIST_FORMATS, levelStart } from "../lists"
import { NOTE_RESTARTS, NUMBER_FORMATS, ofOtherPage, OTHER_PAGE_SWITCH } from "../numberFormats"
import { MAX_COLUMNS } from "../tables"
import { capBefore, dropCapOf } from "../dropCap"
import { isEmptyRegion, spacerGap } from "../emptyRegion"
import { firstMasterName, followerOf, masterStartType } from "../pages"
import { dateCode, decodeAnchor, FIELDS_AS_TEXT, referenceCode } from "../translator"
import type { OdtOrigin, OdtTranslation } from "../types"
import { jpegSize } from "../translate"
import { sliceClock } from "../../slicing"
import { esc, escText, twips as twipsOf } from "../wml"
import {
	AtomPool,
	type Atom,
	hasDeletedMark,
	OdfEmitter,
	OdtWriteRefusal,
	StyleRegistry,
	ListIds,
	cellLook,
	propertiesMarkup,
	propsKey,
	propsOfMarkup,
	withoutNumbering,
	elementMarkup,
	NO_DROP_CAP,
	writtenForm,
	type EmitContext,
	type ListTarget,
	type ParagraphSource
} from "./emit"
import {
	effectiveTabs,
	paragraphAttributes,
	paragraphSources,
	paragraphTextSources,
	NO_STOPS,
	restatedTabs,
	runSources,
	SIDES,
	statedBy,
	statedLine,
	statedRun,
	tabStopsMarkup,
	twipsPoints,
	type ParagraphAttributes,
	type StatedLine
} from "./inverse"
import {
	NOTE_PROPERTIES,
	PARAGRAPH_SKIPPED,
	StyleChains,
	blankStory,
	breaksPageBefore,
	canonicalElement,
	childNamed,
	customMarkOf,
	customMarks,
	descendant,
	firstParagraph,
	readProps,
	sameTabs,
	sectionCarrier,
	shownTabs,
	spacingOver,
	withCapBreak,
	type NoteNumbering,
	type PropertyValue,
	type Props,
	type TableMeanings
} from "./meaning"
import { translateRun, type SpanFrame } from "./span"
import { odfDrawing, placedOnPage } from "./drawings"
import {
	automaticStyles,
	changedFrame,
	changedGroup,
	changedStyle,
	childrenNamed,
	drawnElements,
	groupIn,
	holdsObject,
	shapeReader,
	sourceAttribute,
	type DrawingSource,
	type DrawnElement,
	type ReadAsOne,
	type SourceElement
} from "./sourceFrame"
import { deletedParagraphs } from "../changes"
import { drawsAsOne, isAligned, pictureSize, Z_ORDER_OFFSET, type PictureSize } from "../frames"
import { KEPT_FIELDS, odfText, SPAN_PATH, sourceTextOf, wmlText, type SourceText } from "./sourceText"
import { modeRtl, runProperties, tabs as tabStops } from "../props"
import { StyleMapper } from "../styles"
import type { OdtSource } from "./source"
import { TableSpacing, withoutTableSpacing, type SpacingShift } from "./tableSpacing"
import { rowRtl } from "./tables"
import {
	ATOMS,
	attributeNamed,
	attributeOf,
	BODY_PART,
	canonicalAttribute,
	type ChangeRecord,
	indexOf,
	LOCKING_REASONS,
	type OdtEdits,
	OdtPlan,
	type Region,
	type Segment,
	trackedChangesOf,
	unescape,
	type Unit,
	type UnitTree
} from "./plan"
import {
	byId,
	EditedDocument,
	equalBytes,
	fnv,
	IGNORED_PARTS,
	partRelationships,
	RELS_PART,
	relationshipsOf,
	settingsOf,
	NO_PROPERTIES,
	sameBlock,
	sameButBreak,
	type Relationships,
	type WriteMode,
	type WriteResult
} from "./edited"
import { declaredFaces, inOrder, type Replacement, Stream } from "./stream"
import { matchBlocks } from "./match"
import {
	blocksIn,
	cellColumns,
	cellsOf,
	cellText,
	holdsValue,
	isCellValue,
	LIKE_LIMIT,
	likeness,
	pairLike,
	shiftedFormula,
	showsText,
	tableName,
	valueMarkup,
	type CellSource
} from "./cells"
import {
	blockForms,
	keepsCopied,
	pageRegions,
	REGION_KINDS,
	REGIONS,
	shownKey,
	withEven,
	type PageRegions,
	type RegionKind,
	type RegionStory
} from "./regions"
import { mergeOf, sideOf, TablePair, type PairedCell, type PlacedLine } from "./tablePairs"
import { CELL_END, movedRows, placeRows, rowPlaces, type MovedRows, type RowKeys, type SourceRow } from "./rows"
import { listFlow, type ListFlow, listRestarts, type ListRestarts, numIdOf, sameFlow } from "./listFlow"
import { TOC_INDEXES, tocSpans } from "./indexSpans"
import { savedMeta, sourcePackage, writePackage } from "./package"
import { expectedManifest, expectedMeta, expectedOf, looselyExpectedOf, proveSpans, type SpanPlan, type SpanWindow, verify } from "./proof"

// The source-preserving ODT writer. The document was edited as the WordprocessingML package the translator made
// of it; the docx writer wrote the edited parts, unchanged blocks byte for byte. Each top-level block of the body
// translated from an element of content.xml (the origin table) whose blocks are unchanged keeps that element's
// bytes; a changed one is rewritten where it changed (a paragraph, a table row or cell, in place in its element) or,
// where its structure changed, as a whole from its WordprocessingML (emit.ts), with new automatic styles. Every other
// part of the package is copied as stored. The result is translated again and every block compared with what the
// edit made (meaning.ts): a copied block that reads differently is rewritten in turn; a rewritten block that reads
// differently refuses the save.

export interface OdtWritten {
	readonly bytes: Uint8Array
	// Blocks rewritten, and how many reads the proof took.
	readonly written: number
	readonly rounds: number
	// Which proof proved it: the changed blocks' alone (span.ts), or the whole file's.
	readonly proof?: "span" | "whole"
	// What the save wrote otherwise than the edit has it, for the user to be told.
	readonly notices?: readonly OdtWriteNotice[]
}

// commentPoint: comments over a range kept at the start of their text, an ODF 1.0 or 1.1 annotation marking a point
// (office:annotation-end is new in ODF 1.2).
export interface OdtWriteNotice {
	readonly kind: "commentPoint"
	readonly count: number
}

// Line ends as draw:marker shapes (svg:d in a 20 by 20 box, the tip at the top), named as LibreOffice names them.
const MARKERS: Readonly<Record<string, { readonly name: string; readonly viewBox: string; readonly d: string }>> = {
	triangle: { name: "Arrow", viewBox: "0 0 20 20", d: "M10 0L20 20H0Z" },
	stealth: { name: "Stealth", viewBox: "0 0 20 20", d: "M10 0L20 20L10 14L0 20Z" },
	arrow: { name: "Line_20_Arrow", viewBox: "0 0 20 20", d: "M10 0L20 17L17 20L10 6L3 20L0 17Z" },
	diamond: { name: "Diamond", viewBox: "0 0 20 20", d: "M10 0L20 10L10 20L0 10Z" },
	oval: { name: "Oval", viewBox: "0 0 20 20", d: "M10 0A10 10 0 1 1 10 20A10 10 0 1 1 10 0Z" }
}

// A frame with text of its own.
const TEXT_BOX = /<(?:[A-Za-z0-9_.-]+:)?text-box[\s/>]/u

const LIST = encodeUtf8("list")
const NUMBERED = encodeUtf8("<w:numPr>")
const FORMULA = encodeUtf8("formula")
const TABLE = encodeUtf8("table>")
const COMMENT_STORIES = /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/u

// The edit with each new or changed comment's range collapsed to its start (its end and reference moved there), for a
// document whose annotations mark points; how many it collapsed.
function pointComments(translation: OdtTranslation, edits: OdtEdits): { edits: OdtEdits; count: number } {
	const edited = edits.parts.get("word/comments.xml")

	if (edited === undefined) return { edits, count: 0 }

	const comments = (bytes: Uint8Array | undefined): Map<string, string> =>
		new Map(
			bytes === undefined
				? []
				: [...decodeUtf8(bytes).matchAll(/<w:comment\b[^>]*?\sw:id="([^"]*)"(?:[^>]*?\/>|[\s\S]*?<\/w:comment>)/gu)].map(
						match => [match[1] ?? "", match[0]] as const
					)
		)
	const before = comments(translation.parts.get("word/comments.xml") as Uint8Array | undefined)
	const changed = [...comments(edited)].filter(([id, markup]) => before.get(id) !== markup).map(([id]) => id)

	if (changed.length === 0) return { edits, count: 0 }

	const parts = new Map(edits.parts)
	let count = 0

	for (const [name, bytes] of edits.parts) {
		if (!COMMENT_STORIES.test(name)) continue

		let text = decodeUtf8(bytes)
		const was = text

		for (const id of changed) {
			const start = `<w:commentRangeStart w:id="${id}"/>`
			const end = `<w:commentRangeEnd w:id="${id}"/>`
			const at = text.indexOf(start)

			if (at < 0 || !text.includes(end) || text.startsWith(end, at + start.length)) continue

			const reference = new RegExp(`<w:r>(?:<w:rPr>(?:(?!</w:rPr>)[\\s\\S])*</w:rPr>)?<w:commentReference w:id="${id}"/></w:r>`, "u")
			const run = reference.exec(text)?.[0] ?? ""

			text = text.replace(end, "")

			if (run !== "") text = text.replace(run, "")

			text = text.replace(start, `${start}${end}${run}`)
			count++
		}

		if (text !== was) parts.set(name, encodeUtf8(text))
	}

	return { edits: { ...edits, parts }, count }
}

export interface OdtProofResult {
	readonly locked: readonly RtfLockedBlock[]
	readonly written: number
	// Why each locked unit is (one entry per locked source element).
	readonly reasons: readonly string[]
}

export { OdtWriteRefusal }
export type { OdtEdits }

const MAX_ROUNDS = 4

// The translation's narrowest grid column (twips).
const MIN_GRID_COLUMN = 23
// Changed runs of blocks past which the whole file's proof reads less than one window for each (spanPlan): a window's
// translation makes the document's whole styles part.
const MAX_SPAN_WINDOWS = 16
// The line between columns (style:column-sep) a w:sep writes.
export const COLUMN_SEPARATOR = '<style:column-sep style:width="0.0071in" style:color="#000000" style:height="100%"/>'

// The header and footer references each section (by its w:sectPr) of a document shows.
type SectionReferences = (document: XmlDocument, sectPr: number) => ReadonlyMap<string, string>
const NO_REFERENCES: ReadonlyMap<string, string> = new Map()

// Each section's blocks (`index`: a block's place, `count`: how many there are): its first one, and the one after its last.
function sectionSpans(
	document: XmlDocument,
	sections: readonly number[],
	index: (block: number) => number,
	count: number
): { readonly from: number; readonly to: number }[] {
	let from = 0

	return sections.map(sectPr => {
		const body = document.localName(document.parent(sectPr)) === "body"
		const span = { from, to: body ? count : index(document.parent(document.parent(sectPr))) + 1 }

		from = span.to

		return span
	})
}

// The place among the changed blocks `now` each of `was` pairs with (-1: none), in order: by their kinds, or, where that has
// one in another list place and some of `was` went, by the texts of those left, else (`byPlace`: one of them changed) by list place.
function pairChanged(
	tDoc: XmlDocument,
	was: readonly number[],
	eDoc: XmlDocument,
	now: readonly number[],
	byPlace: boolean
): readonly number[] {
	const kinds = pairKinds(
		was.map(block => tDoc.localName(block)),
		now.map(block => eDoc.localName(block))
	)
	const placed = (pairs: readonly number[]): boolean =>
		pairs.every((e, k) => e < 0 || numberingOf(tDoc, was[k] ?? -1) === numberingOf(eDoc, now[e] ?? -1))

	if (was.length <= now.length || placed(kinds)) return kinds

	const texts = [...matchBlocks(blockTexts(tDoc, was), blockTexts(eDoc, now))]

	const all = (pairs: readonly number[]): boolean => pairs.filter(e => e >= 0).length === now.length

	if (all(texts) && placed(texts)) return texts
	if (!byPlace || all(texts)) return kinds

	const place = (document: XmlDocument, block: number): string => `${document.localName(block)} ${numberingOf(document, block)}`
	const places = [
		...matchBlocks(
			was.map(block => place(tDoc, block)),
			now.map(block => place(eDoc, block))
		)
	]

	return all(places) ? places : kinds
}

// The place among `now` each of `was` pairs with (-1: none), in order: the first with the first, except where a paragraph
// would pair with a table and each block of the shorter side has one of its kind.
function pairKinds(was: readonly string[], now: readonly string[]): number[] {
	const count = Math.min(was.length, now.length)
	const out = was.map((_kind, k) => (k < count ? k : -1))

	if (was.length === now.length || out.every(k => k < 0 || was[k] === now[k])) return out

	const [short, long] = was.length < now.length ? [was, now] : [now, was]
	const places: number[] = []

	for (const kind of short) {
		const place = long.indexOf(kind, (places.at(-1) ?? -1) + 1)

		if (place < 0) return out

		places.push(place)
	}

	return short === was ? places : was.map((_kind, k) => places.indexOf(k))
}

// Whether a section goes on on the page before it: an ODF text:section, or the text after one.
function startsContinuous(document: XmlDocument, sectPr: number): boolean {
	return document.attribute(childNamed(document, sectPr, "type"), "w:val") === "continuous"
}

// The section properties a page layout is set up anew for.
const PAGE_SETUP: readonly string[] = ["pgSz", "pgMar", "cols"]

// A section (its w:sectPr) as eachSection compares it.
interface SectionSetup {
	readonly node: number
	// On the page before it: an ODF text:section's, or the text after one.
	readonly continuous: boolean
	// Its w:type: "nextPage", "oddPage"...
	readonly start: string
	// The headers and footers it shows, those it leaves out the previous section's (ECMA-376 Part 1 §17.10.5): their r:id
	// by "header:default", "footer:first"...
	readonly references: ReadonlyMap<string, string>
	// The keys of those it names itself, in order.
	readonly named: string
	readonly titled: boolean
	// Its other properties by name, without how it starts and the page number it starts at.
	readonly properties: ReadonlyMap<string, string>
}

function sectionSetups(document: XmlDocument, sections: readonly number[]): SectionSetup[] {
	const running = new Map<string, string>()

	return sections.map(node => {
		const start = document.attribute(childNamed(document, node, "type"), "w:val") ?? "nextPage"
		const continuous = start === "continuous"
		const properties = new Map<string, string>()
		const named: string[] = []

		for (const child of elementsOf(document, node)) {
			const local = document.localName(child)

			if (local === "headerReference" || local === "footerReference") {
				const key = `${local.slice(0, 6)}:${document.attribute(child, "w:type") ?? "default"}`

				named.push(key)

				if (!continuous) running.set(key, document.attribute(child, "r:id") ?? "")
			} else if (local === "pgNumType") {
				const format = document.attribute(child, "w:fmt") ?? "decimal"

				if (format !== "decimal") properties.set(local, format)
			} else if (local !== "type" && local !== "titlePg" && !NOTE_PROPERTIES.has(local))
				properties.set(local, canonicalElement(document, child))
		}

		return {
			node,
			continuous,
			start,
			references: new Map(running),
			named: named.sort().join(" "),
			titled: childNamed(document, node, "titlePg") >= 0,
			properties
		}
	})
}

function sameReferences(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
	return a.size === b.size && [...a].every(([key, id]) => b.get(key) === id)
}

// What it costs to write `section` as pages of the page style of `source` (of master pages `pages`): Infinity where a
// copy of that one cannot be made to show it. `regional`: its headers and footers are written with it, whatever they are.
function unlike(
	source: SectionSetup,
	section: SectionSetup,
	pages: OdtTranslation["sections"][number] | undefined,
	regional: boolean
): number {
	let cost = 0

	for (const local of new Set([...source.properties.keys(), ...section.properties.keys()])) {
		if (source.properties.get(local) === section.properties.get(local)) continue
		if (!PAGE_SETUP.includes(local)) return Infinity

		cost++
	}

	if (regional) {
		const keys = new Set([...source.references.keys(), ...section.references.keys()])
		const other = [...keys].filter(key => source.references.get(key) !== section.references.get(key)).length

		// Told apart by them where nothing else does, the nearest one's changed.
		return cost + (other + (source.titled === section.titled ? 0 : 1)) / 1000
	}

	// A first page of its own goes with the page style that starts the chain, one of the same page style's does not.
	if (source.titled && !section.titled && pages?.start === pages?.master) return Infinity

	for (const [key, id] of source.references) {
		const type = key.slice(key.indexOf(":") + 1)

		if (type === "first" && !section.titled) continue
		if (section.references.get(key) !== id) return Infinity
	}

	for (const [key] of section.references) if (!source.references.has(key) && (section.titled || !key.endsWith(":first"))) cost++

	return cost
}

// What the parts of a section a break splits differ in.
const SPLIT_SETUP = new Set(["type", "pgNumType", "headerReference", "footerReference"])

// One write of the edited document.
class OdtWrite {
	private readonly plan: OdtPlan
	private readonly doc: EditedDocument
	private mode: WriteMode
	private readonly tries: SaveTries | undefined
	private readonly content: Stream
	private readonly styles: Stream
	private readonly taken: Set<string>
	private readonly emitter: OdfEmitter
	private readonly context: EmitContext
	private readonly segments: Segment[] = []
	private readonly failed = new Map<number, string>()
	// Single blocks Gate 1 locks (of units otherwise rewritten), by translation block index.
	private readonly failedBlocks = new Map<number, string>()
	// Paragraphs in table cells Gate 1 locks, by translated node.
	private readonly failedParagraphs = new Map<number, string>()
	private written = 0
	// By the scope written for and the w:num.
	private readonly newLists = new Map<string, ListTarget>()
	// What the blocks before the last seeded list position set (seedLists).
	private seeded:
		| {
				to: number
				readonly lists: Map<string, string>
				last: string | undefined
				readonly used: string[]
				readonly numbers: Set<string>
				applied: number
		  }
		| undefined
	private readonly newCommonStyles = new Map<string, string>()
	// content.xml's replacements as written.
	private replaced: Replacement[] = []

	constructor(doc: EditedDocument, mode: WriteMode, tries?: SaveTries) {
		this.tries = tries
		this.plan = doc.plan
		this.doc = doc
		this.mode = mode

		const plan = this.plan

		this.taken = takenNames(plan)
		this.content = new Stream(plan, plan.contentBytes, plan.prologueDocument, this.taken)
		this.styles = new Stream(plan, plan.stylesBytes, plan.stylesDocument, this.taken)

		for (const [stream, scope] of [
			[this.content, "content"],
			[this.styles, "styles"]
		] as const) {
			const forms = new Map<string, Map<string, string>>()

			stream.registry.existing = family => {
				let known = forms.get(family)

				if (known === undefined) {
					known = new Map()

					if (family === "text" || family === "paragraph") {
						for (const name of plan.sheet.automaticNames(family, scope)) {
							if (stream.restyled.has(name)) continue

							const style = plan.sheet.style(family, name, scope)
							const form = style?.automatic === true ? writtenForm(style) : undefined
							const key = form === undefined ? undefined : `${form.attributes}\u0000${form.properties}`

							if (key !== undefined && !known.has(key)) known.set(key, name)
						}
					}

					forms.set(family, known)
				}

				return known
			}
		}

		const eStyles = plan.editedXml("word/styles.xml")
		const chains = new StyleChains(eStyles)
		// The styles the save adds are looked up as the source's are, once written (newCommonStyle).
		const sheet = doc.newStyles.size === 0 ? plan.sheet : plan.sheet.withCommon()

		this.context = {
			scope: "content",
			sheet,
			mapper:
				sheet === plan.sheet
					? plan.mapper
					: new StyleMapper(sheet, new OdfStyleResolver(sheet), { tabsRelativeToIndent: plan.tabsRelativeToIndent }),
			chains,
			sourceChains: doc.changedStyles.size === 0 ? undefined : new StyleChains(plan.translatedXml("word/styles.xml")),
			registry: this.content.registry,
			listIds: this.content.lists,
			fonts: { face: family => this.face(family) },
			tabsRelativeToIndent: plan.tabsRelativeToIndent,
			atoms: new AtomPool(),
			declarations: this.content.declarations,
			paragraphStyle: id => this.paragraphStyleName(id),
			characterStyle: id => this.characterStyleName(id),
			cellSource: (document, cell) => this.sourceCellOf(document, cell),
			lineNear: (document, cell, side, reading) => this.lineNear(document, cell, side, reading),
			textCellStyle: style => this.textCellStyle(style),
			tableName: (document, table) => this.tableNames.get(document)?.get(table),
			hyperlink: (id, document) => {
				const relationship = doc.relsOf(document).get(id)

				return relationship?.external === true ? relationship.target : undefined
			},
			list: numId => this.listTarget(numId),
			levelIndent: (numId, ilvl) => this.levelIndent(numId, ilvl),
			levelStart: (numId, ilvl, continued) => this.levelStart(numId, ilvl, continued),
			countsAgain: (document, paragraph) => document === doc.eBody && this.editedFlow().again.has(paragraph),
			sourceListId: numId => {
				const list = this.cellListOf.get(numId)

				return list !== undefined && list.at < Math.max(this.writingAt, this.tablesTo) ? list.id() : this.sourceListId(numId)
			},
			originStyle: rsid => this.originStyle(rsid),
			tracksOrigin: style => this.untranslated(style, "content"),
			inIndex: (document, paragraph) => document === doc.eBody && this.indexEntries().has(paragraph),
			noteName: (document, reference) => (document === doc.eBody ? this.noteNames().get(reference) : undefined),
			continuesLists: odfVersion(plan.rootOpen) >= 1.2,
			version: odfVersion(plan.rootOpen),
			precedingList: (document, paragraph) => (document === doc.eBody ? this.precedingList(paragraph) : undefined),
			continuedList: (document, paragraph) => (document === doc.eBody ? this.continuedList(paragraph) : undefined),
			sharedList: numId => this.sharedList(numId),
			restatesList: (document, paragraph) => document === doc.eBody && this.restated.has(paragraph),
			// Node numbers are per document: only the body's blocks start page styles.
			masterOf: (document, paragraph) => (document === doc.eBody ? doc.masters.get(paragraph) : undefined),
			pageNumberOf: (document, paragraph) => (document === doc.eBody ? doc.pageNumbers.get(paragraph) : undefined),
			masterNamed: style => this.styleMaster("paragraph", style),
			moreTabs: style => style !== undefined && this.paragraphStops(style) !== undefined,
			pageNumberNamed: style => this.stylePageNumber("paragraph", style) ?? "auto",
			goesOn: (document, paragraph) =>
				document === doc.eBody && !this.mode.prove && doc.eIndex(paragraph) > 0 && !this.startsPageStyle(paragraph),
			pageBreaks: (document, paragraph, last, style, source, made) =>
				document === doc.eBody ? this.pageBreaks(paragraph, last, style, source, made) : undefined,
			breaksAfter: (document, table) => document === doc.eBody && this.breakAfter(table, false) === "page",
			cellRtl: (document, cell) => this.cellModes.get(document)?.get(cell),
			rightToLeft: () => (this.rightToLeft ??= setsRightToLeft(plan)),
			picture: (document, drawing, text) => this.picture(document, drawing, this.content, this.context.atoms, text),
			group: (document, drawing, rtl, inText) => this.group(document, drawing, rtl, inText, this.content, this.context.atoms),
			change: (kind, author, date, deleted) =>
				this.recordChange(this.changes, this.content.declarations, kind, author, date, deleted),
			note: (kind, id) => {
				const note = doc.eNotes[kind].get(id)
				const document = plan.editedXml(`word/${kind}s.xml`)

				return note === undefined || document === undefined ? undefined : { document, node: note.node }
			},
			comment: id => {
				const comment = doc.eComments.get(id)
				const document = plan.editedXml("word/comments.xml")

				return comment === undefined || document === undefined ? undefined : { document, node: comment.node }
			},
			drawingKey: (document, drawing) => drawingKey(document, drawing, doc.relsOf(document), plan.translation),
			pageAnchor: (document, drawing) => {
				const anchor = document === doc.eBody ? this.pageAnchors.get(drawing) : undefined

				return anchor === undefined ? undefined : { kept: anchor.kept, take: markup => void (anchor.markup = markup) }
			},
			shellKey: (document, drawing) => drawingKey(document, drawing, doc.relsOf(document), plan.translation, true),
			noteMark: (kind, id) => (this.sourceMarks ??= customMarks(doc.tBody)).get(`${kind}:${id}`),
			noteKey: (kind, id) => (doc.dirtyNotes.has(`${kind}:${id}`) ? `new:${kind}:${id}` : `${kind}:${id}`),
			fieldKey: (document, field) => fieldKey(document, field),
			strayField: key => this.strayField(key),
			...markNames(plan.contentBytes),
			commentKey: id => (doc.dirtyComments.has(id) ? `new:comment:${id}` : `comment:${id}`),
			commentThread: id => {
				const thread = doc.threads.get(id)
				// (Or by a reply to a reply, which the edit has answer the thread's first.)
				const answered =
					doc.answered.has(id) || (thread?.parent !== undefined && plan.translation.annotationsAnswered?.has(id) === true)

				return thread === undefined && !answered ? undefined : { parent: thread?.parent, resolved: thread?.done === true, answered }
			},
			commentName: (id, registry) => {
				let name = this.commentNames.get(id) ?? plan.translation.annotationNames?.get(id)

				if (name === undefined) {
					name = registry.name("__Annotation__", true)
					this.commentNames.set(id, name)
				}

				return name
			},
			bookmarkName: (document, id) => {
				let names = this.bookmarkNames.get(document)

				if (names === undefined) {
					names = new Map()

					const stack = [document.documentElement()]

					for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
						for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
							if (document.localName(child) === "bookmarkStart")
								names.set(document.attribute(child, "w:id") ?? "", document.attribute(child, "w:name") ?? "")
							else stack.push(child)
						}
					}

					this.bookmarkNames.set(document, names)
				}

				return names.get(id)
			},
			paragraphSources: new Map(),
			links: new Map()
		}
		this.emitter = new OdfEmitter(this.context)
	}

	// The font face a stream declares for a family, declared there when it has none (a face content.xml declares is
	// not one styles.xml's styles may name).
	private face(family: string, stream: Stream = this.content): string {
		stream.declaredFaces ??= declaredFaces(stream === this.content ? stream.bytes.subarray(0, this.plan.prologueEnd) : stream.bytes)

		const declared = stream.declaredFaces.get(family) ?? stream.faceNames.get(family)

		if (declared !== undefined) return declared

		let name = family
		let next = 2

		while (this.plan.sheet.fontFaces.has(name) || this.taken.has(`face:${name}`)) name = `${family}${next++}`

		this.taken.add(`face:${name}`)
		stream.faceNames.set(family, name)
		stream.newFaces.push(
			`<style:font-face${stream.declarations} style:name="${esc(name)}" svg:font-family="${esc(family.includes(" ") ? `'${family}'` : family)}"/>`
		)

		return name
	}

	// The faces of styles.xml, for its own styles.
	private readonly stylesFonts = { face: (family: string) => this.face(family, this.styles) }

	private paragraphStyleName(id: string): string | undefined {
		if (this.plan.sheet.commonStyle("paragraph", id) !== undefined) return id

		return this.newCommonStyle(id, "paragraph")
	}

	private characterStyleName(id: string): string | undefined {
		if (id.startsWith("T_") && this.plan.sheet.commonStyle("text", id.slice(2)) !== undefined) return id.slice(2)

		return this.newCommonStyle(id, "text")
	}

	// A paragraph property a style (`id`, based on `basedOn`) sets, as ODF has it: its space above and below is one setting
	// (meaning.ts spacingOver), its tab stops, counting from its indent, replace those of the style it is based on, and its
	// borders are as the source's style `from` states them.
	private styleProperty(
		id: string,
		basedOn: string | undefined,
		local: string,
		value: PropertyValue,
		from: string | undefined
	): ParagraphAttributes {
		const { chains, sheet, tabsRelativeToIndent } = this.context
		const { pPr } = chains.paragraph(id)

		this.resolver ??= new OdfStyleResolver(sheet)

		const own = local === "pBdr" ? this.resolver.resolve("paragraph", from, "styles").properties("paragraph").attributes : undefined
		const given =
			local === "spacing"
				? spacingOver(chains.inherited(basedOn).get("spacing"), value)
				: local === "tabs"
					? effectiveTabs(pPr.get("tabs"), value)
					: value
		const written = paragraphAttributes(local, given, { tabsRelativeToIndent, marginLeft: leftOf(pPr) / 20, stated: { sheet, own } })

		if (written === undefined) throw new OdtWriteRefusal("styles", `the paragraph property ${local} of a new style`)

		return written
	}

	// A style the edit added (a built-in style applied), written to styles.xml as a common style.
	private newCommonStyle(id: string, family: "paragraph" | "text"): string | undefined {
		const known = this.newCommonStyles.get(id)

		if (known !== undefined) return known

		const node = this.doc.newStyles.get(id)
		const document = this.plan.editedXml("word/styles.xml")

		if (node === undefined || document === undefined) return undefined

		const type = document.attribute(node, "w:type")

		if ((family === "paragraph" ? "paragraph" : "character") !== type) return undefined

		let name = family === "paragraph" ? id : id.startsWith("T_") ? id.slice(2) : id
		let suffix = 2

		while (this.taken.has(name)) name = `${id}${suffix++}`

		this.taken.add(name)
		this.newCommonStyles.set(id, name)

		let displayName = name
		let parent: string | undefined
		let next: string | undefined
		let outline = ""
		const paragraph = new Map<string, string>()
		const text = new Map<string, string>()
		let tabs: string | undefined

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "name") displayName = document.attribute(child, "w:val") ?? name
			else if (local === "basedOn") {
				const based = document.attribute(child, "w:val")

				parent =
					based === undefined
						? undefined
						: family === "paragraph"
							? this.paragraphStyleName(based)
							: this.characterStyleName(based)
			} else if (local === "next" && family === "paragraph") {
				const following = document.attribute(child, "w:val")

				next = following === undefined ? undefined : this.paragraphStyleName(following)
			} else if (local === "pPr") {
				const props: Props = new Map()

				readProps(document, child, props, PARAGRAPH_SKIPPED)

				for (const [property, value] of props) {
					if (property === "outlineLvl") {
						outline = ` style:default-outline-level="${Number(value.attributes.get("val") ?? "0") + 1}"`

						continue
					}

					const based = document.attribute(childNamed(document, node, "basedOn"), "w:val")
					const written = this.styleProperty(id, based, property, value, parent)

					for (const [attribute, item] of written.attributes) paragraph.set(attribute, item)
					for (const [attribute, item] of written.text ?? []) text.set(attribute, item)

					if (written.tabs !== undefined) tabs = written.tabs
				}
			} else if (local === "rPr") {
				const props: Props = new Map()

				readProps(document, child, props)

				for (const property of props.keys()) {
					for (const [attribute, item] of this.styleRunAttributes(id, family, property, props)) text.set(attribute, item)
				}
			}
		}

		const based = this.context.chains.basedOn(id)

		if (family === "paragraph" && tabs === undefined && based !== undefined && this.statesMore(based))
			tabs = this.styleProperty(id, based, "tabs", NO_STOPS, parent).tabs ?? ""

		const properties = `${paragraph.size === 0 && tabs === undefined ? "" : `<style:paragraph-properties${sorted(paragraph)}${tabs === undefined ? "/>" : `>${tabStopsMarkup(tabs)}</style:paragraph-properties>`}`}${text.size === 0 ? "" : `<style:text-properties${sorted(text)}/>`}`

		const markup = `<style:style${this.styles.declarations} style:name="${esc(name)}" style:display-name="${esc(displayName === name ? name : displayName.replace(/^./u, letter => letter.toUpperCase()))}" style:family="${family}"${parent === undefined ? "" : ` style:parent-style-name="${esc(parent)}"`}${next === undefined ? "" : ` style:next-style-name="${esc(next)}"`}${outline}>${properties}</style:style>`
		const added = parseXml(
			encodeUtf8(
				`<office:styles${Object.entries(OdfNs)
					.map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`)
					.join("")}>${markup}</office:styles>`
			)
		)

		this.styles.newCommon.push(markup)
		this.context.sheet.addCommon(added, added.documentElement())

		return name
	}

	// One run property of the edited style `id` in ODF, `props` being the style's own.
	private styleRunAttributes(id: string, family: "paragraph" | "text", local: string, props: Props): [string, string][] {
		const { chains } = this.context
		const shown = family === "paragraph" ? chains.paragraph(id).rPr : chains.character(id)
		// A style's sizes are absolute: the size raised text is a share of does not matter here.
		const written = statedRun(local, props, shown, this.stylesFonts, 12)

		if (written === undefined) throw new OdtWriteRefusal("styles", `the run property ${local} of a style`)

		return written
	}

	// Whether a source paragraph style has to state its tab stops anew: the edit moved them, and it states its own, which
	// replace those of the style it is based on, or those would count from its indent (TabsRelativeToIndent), or not be
	// the edit's (statesMore).
	private movesTabs(id: string): boolean {
		const { chains, sourceChains, tabsRelativeToIndent } = this.context
		const now = chains.paragraph(id).pPr

		if (sourceChains === undefined || sameTabs(sourceChains.paragraph(id).pPr, now, tabsRelativeToIndent)) return false
		if (this.ownStops(id) || this.statesMore(id)) return true

		return tabsRelativeToIndent && shownTabs(now) !== "" && leftOf(now) !== leftOf(chains.paragraph(chains.basedOn(id)).pPr)
	}

	private ownStops(id: string): boolean {
		return (
			this.plan.sheet
				.commonStyle("paragraph", id)
				?.properties.get("paragraph")
				?.children.some(item => item.name === "style:tab-stops") === true
		)
	}

	private readonly movedStops = new Map<string, { readonly tabs: PropertyValue; readonly stops: OdfElement } | undefined>()

	// The tab stops the translation gave the paragraphs of a source's common style as their own, those its style inherits
	// counting from its indent (paragraphProperties), where the edit gives the style others: stated in the style, the
	// paragraphs show them as they are.
	private paragraphStops(id: string): { readonly tabs: PropertyValue; readonly stops: OdfElement } | undefined {
		if (this.movedStops.has(id)) return this.movedStops.get(id)

		const { chains, sourceChains, tabsRelativeToIndent } = this.context
		let found: { readonly tabs: PropertyValue; readonly stops: OdfElement } | undefined

		if (
			tabsRelativeToIndent &&
			sourceChains !== undefined &&
			this.plan.sheet.commonStyle("paragraph", id) !== undefined &&
			!sameTabs(sourceChains.paragraph(id).pPr, chains.paragraph(id).pPr, true)
		) {
			const { inheritedTabs, fontSize, resolvedParagraph } = this.plan.mapper.paragraph(id, "styles")
			const marginLeft = parseLength(resolvedParagraph.get("fo:margin-left")) ?? 0

			if (inheritedTabs !== undefined && twipsOf(inheritedTabs.marginLeft) !== twipsOf(marginLeft)) {
				const { stops } = inheritedTabs
				const tabs = propsOfMarkup(
					tabStops(stops, { tabsRelativeToIndent, marginLeft, inheritedTabs, fontSize, indents: false }),
					new Map()
				).get("tabs")

				if (tabs !== undefined) found = { tabs, stops }
			}
		}

		this.movedStops.set(id, found)

		return found
	}

	// Whether a paragraph style, or the one it takes its tab stops from, is written with more of them than the edit says
	// (paragraphStops).
	private statesMore(id: string): boolean {
		const { chains } = this.context
		const seen = new Set<string>()

		for (let at: string | undefined = id; at !== undefined && !seen.has(at) && !this.ownStops(at); at = chains.basedOn(at)) {
			if (this.paragraphStops(at) !== undefined) return true

			seen.add(at)
		}

		return false
	}

	// The automatic paragraph styles likewise, for every paragraph of theirs. And those that ask for a page break after them
	// (or none) take it back where the style they come from breaks the page before them now, which their paragraphs then
	// show.
	private restyledAutomatic(): void {
		const { plan, doc } = this
		const { chains, sourceChains } = this.context

		if (sourceChains === undefined) return

		for (const [stream, scope, document] of [
			[this.content, "content", plan.prologueDocument],
			[this.styles, "styles", plan.stylesDocument]
		] as const) {
			for (const [name, element] of automaticStyles(document, "paragraph")) {
				const style = plan.mapper.paragraph(name, scope)
				const tabs = this.movedAutomaticTabs(style)
				const own = plan.sheet.style("paragraph", name, scope)?.properties.get("paragraph")
				const breaks =
					doc.restarted.has(style.styleId ?? chains.defaultParagraphStyle ?? "") &&
					oneBreak(own?.attributes ?? new Map()).has("fo:break-after")
				const [properties] = tabs === undefined && !breaks ? [] : childrenNamed(element, "style:paragraph-properties")

				if (properties === undefined) continue

				const { namespaces, node } = properties
				const start = document.start(node)
				const end = document.openEnd(node)
				const open = decodeUtf8(document.bytes, start, end)
				const text = breaks ? startTagOf(properties, node, open, NO_BREAKS) : open

				stream.restyled.add(name)

				// An element without content is replaced whole by its new tab stops.
				if (breaks && (tabs === undefined || !document.isSelfClosing(node)))
					stream.replacements.push({ start, end, text, segment: -1 })
				if (tabs !== undefined)
					stream.replacements.push({
						...tabsReplacement(document, namespaces, node, tabs.written, stream.declarations, text),
						segment: -1
					})
			}
		}
	}

	// The tab stops an automatic paragraph style has to state (`written`: undefined for none of its own) where the edit moved
	// those of its common style; undefined where what it has stands.
	private movedAutomaticTabs(style: ReturnType<StyleMapper["paragraph"]>): { readonly written: string | undefined } | undefined {
		const { chains, sourceChains, tabsRelativeToIndent } = this.context
		const now = chains.paragraph(style.styleId).pPr

		if (sourceChains === undefined || sameTabs(sourceChains.paragraph(style.styleId).pPr, now, tabsRelativeToIndent)) return undefined

		const { inheritedTabs, fontSize, ownIndent } = style
		const own = style.children.find(item => item.name === "style:tab-stops")

		if (own === undefined && !(tabsRelativeToIndent && ownIndent)) return undefined

		const marginLeft = parseLength((ownIndent ? style.paragraph : style.resolvedParagraph).get("fo:margin-left")) ?? 0
		// What the translation gave its paragraphs of their own (paragraphProperties).
		const stops = own ?? (inheritedTabs?.marginLeft === marginLeft ? undefined : inheritedTabs?.stops)
		const direct =
			stops === undefined
				? undefined
				: propsOfMarkup(
						tabStops(stops, { tabsRelativeToIndent, marginLeft, inheritedTabs, fontSize, indents: false }),
						new Map()
					).get("tabs")
		const stated = restatedTabs(direct, tabsRelativeToIndent)

		return {
			written:
				stated === undefined
					? undefined
					: this.emitter.tabStopMarkup(
							effectiveTabs(now.get("tabs"), stated),
							ownIndent ? marginLeft : leftOf(now) / 20,
							style.styleId,
							style.styleId ?? this.plan.mapper.defaultParagraphStyle,
							this.emitter.pairedStops(direct, stops)
						)
		}
	}

	// Page setup the edit changed (w:sectPr of the same sections): written to the page layout each section reads
	// (style:page-layout-properties, Part 3 §17.2): size, orientation, margins and columns. A layout two sections share
	// changes for both; one a section changed differently from another is refused.
	private pageSetup(): void {
		const doc = this.doc
		const sections = (document: XmlDocument, body: readonly number[], last: number): number[] => {
			const out: number[] = []

			for (const block of body) {
				if (document.localName(block) !== "p") continue

				const pPr = childNamed(document, block, "pPr")
				const sectPr = pPr < 0 ? -1 : childNamed(document, pPr, "sectPr")

				if (sectPr >= 0) out.push(sectPr)
			}

			if (last >= 0) out.push(last)

			return out
		}
		let before = sections(doc.tBody, doc.tBlocks, doc.tSection)
		let after = sections(doc.eBody, doc.eBlocks, doc.eSection)

		this.editedSections = after
		this.sourceSections = before

		if (!this.mode.prove && this.tries !== undefined && this.tries.regional === undefined) {
			this.tries.regional = this.regionsEdited(before, after)

			// Nothing else writes them.
			if (this.tries.regional) this.mode = { ...this.mode, eachSection: true, regional: true }
		}

		if (this.mode.eachSection) {
			this.eachSection(before, after)

			return
		}

		let layouts: readonly SectionLayout[] = this.plan.translation.sections
		let split = new Set<number>()
		// Each section's header and footer references, those it leaves out the previous section's (ECMA-376 Part 1
		// §17.10.5); continuous sections take none. By document: the nodes of both are numbered alike.
		const shownIn = new Map<XmlDocument, Map<number, ReadonlyMap<string, string>>>()
		const references: SectionReferences = (document, sectPr) => shownIn.get(document)?.get(sectPr) ?? NO_REFERENCES
		const inherit = (document: XmlDocument, list: readonly number[]): void => {
			const running = new Map<string, string>()
			const found = new Map<number, ReadonlyMap<string, string>>()

			shownIn.set(document, found)

			for (const sectPr of list) {
				if (!startsContinuous(document, sectPr)) {
					for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
						const local = document.localName(child)

						if (local === "headerReference" || local === "footerReference")
							running.set(`${local}:${document.attribute(child, "w:type") ?? "default"}`, canonicalElement(document, child))
					}
				}

				// A first page's show where the section has one alone.
				const titled = childNamed(document, sectPr, "titlePg") >= 0

				found.set(sectPr, new Map([...running].filter(([key]) => titled || !key.endsWith(":first"))))
			}
		}

		inherit(doc.tBody, before)
		inherit(doc.eBody, after)

		const parted = before.length < 2 && after.length < 2 ? () => false : this.breakMoves(before, after)
		const [was, now] = [before, after]
		// A section showing another's headers is that one, joined to it: no other edit changes the ones it names.
		const moved = (section: number, edited: number): boolean => {
			const shown = references(doc.eBody, now[edited] ?? -1)

			return (
				parted(section, edited) ||
				[...references(doc.tBody, was[section] ?? -1)].some(([key, reference]) => shown.get(key) !== reference)
			)
		}

		if (
			before.length !== after.length ||
			(before.some((_node, k) => moved(k, k)) && !this.movedSections(before, after, references, moved))
		) {
			doc.repaged = true

			const paired = this.sectionBreaks(before, after, references, moved)

			before = paired.before
			after = paired.after
			layouts = paired.layouts
			split = paired.split
		}

		const patches = new Map<string, Replacement>()
		const pairs = new Map(before.map((node, k) => [node, after[k] ?? -1]))

		this.sectionPairs = pairs

		const setup = (document: XmlDocument, sectPr: number): string => {
			let out = ""

			for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				// Note numbering is the document's (EditedDocument.notes, written as text:notes-configuration).
				if (local === "headerReference" || local === "footerReference" || NOTE_PROPERTIES.has(local)) continue
				if (local === "type" && document.attribute(child, "w:val") === "nextPage") continue
				// A split section's restart of page numbering went with its first part (written where it was).
				if (local === "pgNumType" && (split.has(sectPr) || split.has(pairs.get(sectPr) ?? -1))) continue

				out += canonicalElement(document, child)
			}

			return out + [...references(document, sectPr)].sort().join("")
		}
		const columns = (document: XmlDocument, sectPr: number): string => {
			const cols = childNamed(document, sectPr, "cols")

			return cols < 0 ? "" : canonicalElement(document, cols)
		}
		// The section whose page section `k` is on.
		const pageOf = (k: number): number => {
			let page = k

			while (page > 0 && startsContinuous(doc.eBody, after[page] ?? -1)) page--

			return page
		}
		const left: number[] = []
		const columnsChanged = new Set<string>()
		const targets: { k: number; edited: number; layout: string; first: boolean; patch: Replacement; spacers: boolean }[] = []

		before.forEach((section, k) => {
			const edited = after[k] ?? -1

			if (setup(doc.tBody, section) === setup(doc.eBody, edited)) {
				left.push(k)

				return
			}

			doc.repaged = true

			// One that opens a page (columned, not continuous) has its page set up as any, its columns its own.
			const opens = !startsContinuous(doc.tBody, section)
			const recolumned =
				k < before.length - 1 && layouts[k]?.columned === true && columns(doc.tBody, section) !== columns(doc.eBody, edited)
			const page = after[pageOf(k)] ?? -1
			// The text after a text:section is the page's own: set up as its page is, there is nothing of its own to write.
			const follows =
				page !== edited && columns(doc.tBody, section) === columns(doc.eBody, edited) && sameSetup(doc.eBody, edited, page)

			if (recolumned || (!opens && (k < before.length - 1 || follows))) {
				const samePage = this.sectionColumns(section, edited, page, opens)

				if (samePage) return
			} else if (columns(doc.tBody, section) !== columns(doc.eBody, edited)) {
				columnsChanged.add(layouts[k]?.layout ?? "")
			}

			const layout = layouts[k]?.layout

			// No page layout, or the unnamed default one (style:default-page-layout) of a document without master pages.
			if (layout === undefined || (layout === "" && this.plan.sheet.masterPages.size === 0)) {
				this.firstPageLayout(section, edited, before.length)

				return
			}

			// A section with a first page of its own (titlePg, a style:next-style-name chain, §16.9) shows its first
			// page on the first master's layout and the rest on its master's: each set up with the headers it shows.
			const refs = references(doc.eBody, edited)
			const master = layouts[k]?.master
			const start = layouts[k]?.start
			const titled = start !== undefined && start !== master && childNamed(doc.eBody, edited, "titlePg") >= 0
			const target = (name: string, first: boolean): void => {
				const spacers = this.spacers.length
				// Each layout shows the headers of its own pages: the first page's, or the rest's.
				const own = titled ? new Map([...refs].filter(([key]) => key.endsWith(":first") === first)) : refs
				const patch = this.layoutPatch(doc.tBody, section, doc.eBody, edited, name, own, split.has(edited), recolumned)

				targets.push({ k, edited, layout: name, first, patch, spacers: this.spacers.length > spacers })
			}

			target(layout, false)

			if (titled) {
				const firstLayout = this.plan.sheet.masterPages.get(start)?.pageLayout

				if (firstLayout !== undefined) target(firstLayout, true)
			}
		})

		// The layouts each section left as it was shows.
		const leftLayouts = new Map<number, string[]>()

		for (const k of left) {
			const names = [layouts[k]?.layout]
			const start = layouts[k]?.start

			if (start !== undefined) names.push(this.plan.sheet.masterPages.get(start)?.pageLayout)

			leftLayouts.set(
				k,
				names.filter((name): name is string => name !== undefined)
			)
		}

		// A page layout is the page's for every section on it (Part 3 §16.5): set up in place where every section on it
		// is set up alike; otherwise each changed section takes copies of its master pages on copies of their layouts.
		// A section of its own (an ODF text:section, continuous) shows the page; it takes its columns too (§16.9).
		const copied = new Set<number>()

		for (let settled = false; !settled;) {
			settled = true

			for (const layout of new Set(targets.map(item => item.layout))) {
				const group = targets.filter(item => item.layout === layout && !copied.has(item.k))

				if (group.length === 0) continue

				const others = left.filter(k => leftLayouts.get(k)?.includes(layout) === true)
				const own = others.filter(k => startsContinuous(doc.tBody, before[k] ?? -1))
				const paged = others.length > own.length

				if (paged || this.sharedLayouts.has(layout) || new Set(group.map(item => item.patch.text)).size > 1) {
					// A text:section goes along with the section that opens its page: not in columns of the page's anew, which it
					// would flow in, and a copy can start only at that one.
					if (
						own.some(k => columnsChanged.has(layout) && group.some(item => item.k === pageOf(k))) ||
						(own.length > 0 && group.some(item => startsContinuous(doc.tBody, before[item.k] ?? -1)))
					)
						throw new OdtWriteRefusal(
							"sections",
							"a page layout a section of its own shares, set up apart from the pages around it"
						)

					for (const item of group) copied.add(item.k)

					settled = false
				}
			}
		}

		for (const item of targets) {
			if (copied.has(item.k)) continue

			for (const k of left.filter(other => leftLayouts.get(other)?.includes(item.layout) === true)) {
				// Text on a page with columns flows in them, a text:section's included (Part 3, style:columns of
				// style:page-layout-properties): no part of one page style can keep a column count of its own.
				if (columnsChanged.has(layouts[item.k]?.layout ?? "") && childNamed(doc.tBody, before[k] ?? -1, "cols") < 0) {
					throw new OdtWriteRefusal(
						"sections",
						"the page's columns where a section of its own follows them (ODF page columns hold every section on the page)"
					)
				}
			}

			patches.set(item.layout, item.patch)
		}

		for (const k of copied) {
			const own = targets.filter(item => item.k === k)
			const pagesTarget = own.find(item => !item.first)
			const firstTarget = own.find(item => item.first)

			if (own.some(item => item.spacers))
				throw new OdtWriteRefusal("sections", "a header's or footer's spacing on a page layout other sections share")

			const block = this.sectionStart(after, k)
			const master = layouts[k]?.master
			const start = layouts[k]?.start

			if (block < 0 || master === undefined || pagesTarget === undefined)
				throw new OdtWriteRefusal("sections", "a section starting where no block starts")

			this.pageChanged = true

			const copy = this.layoutCopy(pagesTarget.layout, pagesTarget.patch)
			const first = start === undefined || start === master ? undefined : this.plan.sheet.masterPages.get(start)

			if (start !== undefined && start !== master && (first === undefined || first.next !== master))
				throw new OdtWriteRefusal("sections", "a first page whose next page style is not its section's")

			// The master page the section starts at, whose next is the section's (style:next-style-name, §16.9).
			const firstCopy =
				firstTarget === undefined
					? undefined
					: firstTarget.layout === pagesTarget.layout && firstTarget.patch.text === pagesTarget.patch.text
						? copy
						: this.layoutCopy(firstTarget.layout, firstTarget.patch)
			// A page style of its own at `at`: copies of the section's master pages (each start its own, so two
			// sections in a row stay two).
			const startAt = (at: number): void => {
				doc.masters.set(at, this.startingAt({ master, start }, this.sectionRegions.get(pagesTarget.edited) ?? [], copy, firstCopy))
				doc.forced.add(at)
			}

			startAt(block)

			// The part a new break split off, set up as this one, shows the same pages.
			const follower = this.followers.get(pagesTarget.edited)

			if (follower !== undefined && follower >= 0) startAt(follower)
		}

		for (const patch of patches.values()) this.styles.replacements.push(patch)

		for (const layout of patches.keys()) this.patchedLayouts.add(layout)

		if (patches.size > 0 || this.newMasters.some(master => master.layout !== undefined)) this.pageChanged = true
	}

	private pageChanged = false
	// The space the body's tables add to the paragraphs beside them (tableSpacing.ts); undefined: no table has any.
	private tableSpacing: TableSpacing | undefined = undefined
	// A new section's first part set up as the rest of the section it split, by that rest's w:sectPr: its start block.
	private readonly followers = new Map<number, number>()
	// Layouts a new section's first part shows as the source had them (a page setup elsewhere keeps them).
	private readonly sharedLayouts = new Set<string>()
	// Every section of the edit, by its w:sectPr, in order.
	private editedSections: readonly number[] | undefined
	// Every section of the source, by its w:sectPr, in order; and the edit's section each one the edit keeps is.
	private sourceSections: readonly number[] = []
	private sectionPairs: ReadonlyMap<number, number> = new Map()
	private readonly patchedLayouts = new Set<string>()

	// Header and footer tables that follow the page of a layout set up anew in place keep the widths they show
	// (those a rewritten header writes anew aside).
	private fixRegionTables(): void {
		const styles = this.plan.stylesDocument

		for (const master of this.plan.sheet.masterPages.values()) {
			if (master.pageLayout === undefined || !this.patchedLayouts.has(master.pageLayout) || master.node < 0) continue

			for (const fix of this.regionTableFixes(styles.start(master.node), styles.end(master.node))) {
				if (!this.styles.replacements.some(item => item.start < fix.end && fix.start < item.end)) this.styles.replacements.push(fix)
			}
		}
	}

	// A document without master pages shows a default page (Part 3 §16.9): set up, it gains a page layout and the
	// master page that names it, the first, which every page without one of its own takes (§16.5).
	private firstPageLayout(section: number, edited: number, sections: number): void {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const root = styles.documentElement()
		let automatic = false
		let masters = -1

		for (let child = styles.firstChildElement(root); child >= 0; child = styles.nextSiblingElement(child)) {
			const element = elementName(styles, namespaces, child)

			if (element === "office:master-styles") masters = child
			if (element === "office:automatic-styles") automatic = true
		}

		if (masters >= 0 && styles.firstChildElement(masters) >= 0)
			throw new OdtWriteRefusal("sections", "page setup of a section without a page layout")

		if (!automatic || sections !== 1 || this.plan.sheet.masterPages.size > 0) {
			throw new OdtWriteRefusal("sections", "page setup of a section without a page layout")
		}

		const eDoc = this.doc.eBody

		if (childNamed(eDoc, edited, "headerReference") >= 0 || childNamed(eDoc, edited, "footerReference") >= 0) {
			throw new OdtWriteRefusal("sections", "a header or footer on a page without a master page")
		}

		const tDoc = this.doc.tBody
		const numbering = childNamed(tDoc, section, "lnNumType")

		// Line numbering is the document's (text:linenumbering-configuration): kept as it was, never removed.
		if (numbering >= 0 && childNamed(eDoc, edited, "lnNumType") < 0)
			throw new OdtWriteRefusal("sections", "the section property lnNumType")

		// The side the pages start on is the default page layout's (style:page-usage), kept on the layout set up anew.
		const start = masterStartType(this.plan.sheet, "")
		// A missing w:type is nextPage; the layout written keeps the start type it had, so no other is taken.
		const type = eDoc.attribute(childNamed(eDoc, edited, "type"), "w:val") ?? "nextPage"

		if (type !== start) throw new OdtWriteRefusal("sections", `a ${type} section start`)

		for (let child = eDoc.firstChildElement(edited); child >= 0; child = eDoc.nextSiblingElement(child)) {
			const local = eDoc.localName(child)

			if (local === "lnNumType" && numbering >= 0 && canonicalElement(tDoc, numbering) === canonicalElement(eDoc, child)) continue
			if (local === "type") continue
			if (local !== "pgSz" && local !== "pgMar" && local !== "cols" && !NOTE_PROPERTIES.has(local))
				throw new OdtWriteRefusal("sections", `the section property ${local}`)
		}

		const layout = this.newLayout(edited)
		const registry = this.styles.registry
		const master = registry.name("Standard")

		this.addMasters(
			`<style:master-page${this.styles.declarations} style:name="${esc(master)}" style:page-layout-name="${esc(layout)}"/>`
		)
		this.pageChanged = true
	}

	// Master pages added to styles.xml's office:master-styles, made where it has none.
	private addMasters(pages: string): void {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const root = styles.documentElement()
		const masters = elementsOf(styles, root).find(node => elementName(styles, namespaces, node) === "office:master-styles")

		if (masters === undefined) {
			const at = styles.contentEnd(root)

			this.styles.replacements.push({
				start: at,
				end: at,
				text: `<office:master-styles${this.styles.declarations}>${pages}</office:master-styles>`
			})
		} else if (styles.isSelfClosing(masters)) {
			this.styles.replacements.push({
				start: styles.start(masters),
				end: styles.end(masters),
				text: `${decodeUtf8(styles.raw(masters)).replace(/\s*\/>$/u, ">")}${pages}</${styles.name(masters)}>`
			})
		} else this.styles.replacements.push({ start: styles.contentEnd(masters), end: styles.contentEnd(masters), text: pages })
	}

	// A page layout of the page edited section `edited` is on, where the source has none for it: the size, margins and
	// columns (a text:section's own: `columned`), and with `gaps` the space its headers and footers (those it shows) reach
	// past the margin.
	private newLayout(edited: number, gaps: ReadonlyMap<RegionKind, number> = new Map(), columned = false): string {
		const eDoc = this.doc.eBody
		const value = (local: string, key: string): number => Number(eDoc.attribute(childNamed(eDoc, edited, local), `w:${key}`) ?? "0")
		const cols = childNamed(eDoc, edited, "cols")
		const columns = columned
			? ""
			: columnsMarkup(
					Number(eDoc.attribute(cols, "w:num") ?? "1") || 1,
					value("cols", "space"),
					eDoc.attribute(cols, "w:sep") === "1",
					eDoc.attribute(cols, "w:equalWidth")
				)
		const margin = (kind: RegionKind, edge: "top" | "bottom"): string => twipsPoints(value("pgMar", gaps.has(kind) ? kind : edge))
		const region = (kind: RegionKind, edge: "top" | "bottom", spacing: string): string => {
			const gap = gaps.get(kind)

			if (gap === undefined) return ""

			const extent = Math.max(0, value("pgMar", edge) - value("pgMar", kind))

			return `<style:${kind}-style><style:header-footer-properties fo:min-height="${twipsPoints(extent)}" ${spacing}="${twipsPoints(gap)}"/></style:${kind}-style>`
		}
		const properties = `<style:page-layout-properties fo:page-width="${twipsPoints(value("pgSz", "w"))}" fo:page-height="${twipsPoints(value("pgSz", "h"))}" style:print-orientation="${eDoc.attribute(childNamed(eDoc, edited, "pgSz"), "w:orient") === "landscape" ? "landscape" : "portrait"}" fo:margin-top="${margin("header", "top")}" fo:margin-bottom="${margin("footer", "bottom")}" fo:margin-left="${twipsPoints(value("pgMar", "left"))}" fo:margin-right="${twipsPoints(value("pgMar", "right"))}"${columns === "" ? "/>" : `>${columns}</style:page-layout-properties>`}${region("header", "top", "fo:margin-bottom")}${region("footer", "bottom", "fo:margin-top")}`
		const side = this.plan.sheet.defaultPageLayout?.usage
		// Right or left pages only as the source's default page layout was; else mirrored as the edit set the document,
		// else as that layout was (Pages: no master page).
		const usage = side === "right" || side === "left" ? side : (this.doc.mirror ?? side === "mirrored") ? "mirrored" : undefined

		return this.styles.registry.element(
			`page-layout\u0000${usage === undefined ? "" : `${usage}\u0000`}${properties}`,
			"pm",
			name =>
				`<style:page-layout${this.styles.declarations} style:name="${esc(name)}"${usage === undefined ? "" : ` style:page-usage="${usage}"`}>${properties}</style:page-layout>`
		)
	}

	// Paragraph and character styles the edit changed: the common style of that name rewritten in styles.xml where
	// its properties changed (Part 3 §16.2), everything else of it kept.
	private changedCommonStyles(): void {
		const doc = this.doc

		if (doc.changedStyles.size === 0) return

		const before = this.plan.translatedXml("word/styles.xml")
		const after = this.plan.editedXml("word/styles.xml")

		if (before === undefined || after === undefined) return

		const document = this.plan.stylesDocument
		const namespaces = new Namespaces(document)

		for (const [id, nodes] of new Map([...doc.changedStyles, ...this.restatedStyles()])) {
			const paragraphStyle = after.attribute(nodes.after, "w:type") === "paragraph"
			const family = paragraphStyle ? "paragraph" : "text"
			const name = paragraphStyle ? id : id.startsWith("T_") ? id.slice(2) : undefined

			if (name === undefined || this.plan.sheet.commonStyle(family, name) === undefined) {
				throw new OdtWriteRefusal("styles", `the edit changed the style ${id}, which the document does not have`)
			}

			// The style it is based on (style:parent-style-name) and, for a paragraph style, the next paragraph's
			// (style:next-style-name) are start tag attributes; what else besides the properties changed has no
			// place to go: refused.
			const links = paragraphStyle
				? ([
						["basedOn", "parent-style-name"],
						["next", "next-style-name"]
					] as const)
				: ([["basedOn", "parent-style-name"]] as const)
			const others = (xml: XmlDocument, node: number): string => {
				let out = ""

				for (let child = xml.firstChildElement(node); child >= 0; child = xml.nextSiblingElement(child)) {
					const local = xml.localName(child)

					if (
						local !== "pPr" &&
						local !== "rPr" &&
						local !== "name" &&
						local !== "rsid" &&
						!links.some(([link]) => link === local)
					)
						out += canonicalElement(xml, child)
				}

				return out
			}

			if (others(before, nodes.before) !== others(after, nodes.after))
				throw new OdtWriteRefusal("styles", `the style ${id} beyond its properties`)

			const props = (xml: XmlDocument, node: number, local: string): Props => {
				const out: Props = new Map()
				const element = childNamed(xml, node, local)

				if (element >= 0) readProps(xml, element, out, local === "pPr" ? PARAGRAPH_SKIPPED : undefined)

				return out
			}
			const paragraph = new Map<string, string | undefined>()
			const text = new Map<string, string | undefined>()
			// Its tab stops as they are now: undefined where unchanged, "" where the style has none of its own any more.
			let tabs: string | undefined
			const tabsMoved = paragraphStyle && this.movesTabs(id)
			const wasP = props(before, nodes.before, "pPr")
			const nowP = props(after, nodes.after, "pPr")

			for (const local of new Set([...wasP.keys(), ...nowP.keys(), ...(tabsMoved ? ["tabs"] : [])])) {
				const was = wasP.get(local)
				const now = nowP.get(local)

				if (was !== undefined && now !== undefined && samePropertyValue(was, now) && !(local === "tabs" && tabsMoved)) continue
				if (local === "outlineLvl" || local === "numPr") throw new OdtWriteRefusal("styles", `the style ${id}'s ${local}`)

				for (const attribute of paragraphSources(local)) paragraph.set(attribute, undefined)
				for (const attribute of paragraphTextSources(local)) text.set(attribute, undefined)

				if (local === "tabs") tabs = ""
				const stated = local === "tabs" && tabsMoved ? restatedTabs(now, this.plan.tabsRelativeToIndent) : now

				if (stated === undefined) continue

				if (local === "tabs") {
					const { pPr } = this.context.chains.paragraph(id)
					const more = this.paragraphStops(id)
					const shown = effectiveTabs(pPr.get("tabs"), stated)
					const markup = this.emitter.tabStopMarkup(
						more === undefined ? shown : effectiveTabs(shown, more.tabs),
						leftOf(pPr) / 20,
						id,
						name,
						this.emitter.pairedStops(more?.tabs, more?.stops)
					)

					if (markup === undefined) throw new OdtWriteRefusal("styles", `the paragraph property ${local} of a new style`)

					tabs = tabStopsMarkup(markup)

					continue
				}

				const written = this.styleProperty(
					id,
					after.attribute(childNamed(after, nodes.after, "basedOn"), "w:val"),
					local,
					stated,
					name
				)

				for (const [attribute, value] of written.attributes) paragraph.set(attribute, value)
				for (const [attribute, value] of written.text ?? []) text.set(attribute, value)

				if (written.tabs !== undefined) tabs = tabStopsMarkup(written.tabs)
			}

			const wasR = props(before, nodes.before, "rPr")
			const nowR = props(after, nodes.after, "rPr")

			for (const local of new Set([...wasR.keys(), ...nowR.keys()])) {
				const was = wasR.get(local)
				const now = nowR.get(local)

				if (was !== undefined && now !== undefined && samePropertyValue(was, now)) continue

				for (const attribute of runSources(local)) text.set(attribute, undefined)

				if (!nowR.has(statedBy(local, nowR))) continue

				for (const [attribute, value] of this.styleRunAttributes(id, family, local, nowR)) text.set(attribute, value)
			}

			const element = this.styleElement(document, namespaces, "office:styles", family, name)

			if (element < 0) throw new OdtWriteRefusal("styles", `the style ${name} in styles.xml`)

			const base = after.attribute(childNamed(after, nodes.after, "basedOn"), "w:val")
			const kept =
				!paragraphStyle || base === before.attribute(childNamed(before, nodes.before, "basedOn"), "w:val")
					? undefined
					: this.keptOverBase(id, base)

			for (const [attribute, value] of kept?.attributes ?? []) paragraph.set(attribute, value)

			if (paragraphStyle) {
				for (const [attribute, value] of this.partsOverBase(
					id,
					before.attribute(childNamed(before, nodes.before, "basedOn"), "w:val"),
					base
				))
					if (!paragraph.has(attribute)) paragraph.set(attribute, value)
			}

			const rewrite = (kind: string, changes: Map<string, string | undefined>, newTabs: string | undefined): string | undefined => {
				const dropCap = kind === "paragraph" ? (kept?.dropCap ?? "") : ""

				if (changes.size === 0 && newTabs === undefined && dropCap === "") return undefined

				const tag = `style:${kind}-properties`
				let source = -1

				for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
					if (elementName(document, namespaces, child) === tag) source = child
				}

				const attributes = new Map<string, string>()

				if (source >= 0)
					for (const attribute of document.attributes(source))
						attributes.set(canonicalAttribute(namespaces, source, attribute.name), attribute.value)

				for (const [key, value] of changes) {
					if (value === undefined) attributes.delete(key)
					else attributes.set(key, value)
				}

				let stops = ""
				let inner = ""

				for (
					let child = source < 0 ? -1 : document.firstChildElement(source);
					child >= 0;
					child = document.nextSiblingElement(child)
				) {
					const raw = decodeUtf8(document.raw(child))

					if (elementName(document, namespaces, child) === "style:tab-stops") stops = raw
					else inner += raw
				}

				if (newTabs !== undefined) stops = newTabs

				// In schema order (Part 3 §17.6).
				inner = stops + dropCap + inner

				return `<${tag}${this.styles.declarations}${[...attributes].map(([key, value]) => ` ${key}="${esc(value)}"`).join("")}${inner === "" ? "/>" : `>${inner}</${tag}>`}`
			}
			// The properties first, paragraph before text (their schema order, Part 3 §16.2), then the rest as it is.
			let properties = ""
			let rest = ""
			const sourceOf = (tag: string): string => {
				for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
					if (elementName(document, namespaces, child) === tag) return decodeUtf8(document.raw(child))
				}

				return ""
			}

			properties += rewrite("paragraph", paragraph, tabs) ?? sourceOf("style:paragraph-properties")
			properties += rewrite("text", text, undefined) ?? sourceOf("style:text-properties")

			for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
				const tag = elementName(document, namespaces, child)

				if (tag !== "style:paragraph-properties" && tag !== "style:text-properties") rest += decodeUtf8(document.raw(child))
			}

			const children = properties + rest
			const open = decodeUtf8(document.raw(element).subarray(0, document.openEnd(element) - document.start(element)))
			let start = document.isSelfClosing(element) ? open.replace(/\s*\/>$/u, ">") : open

			for (const [local, attribute] of links) {
				const now = after.attribute(childNamed(after, nodes.after, local), "w:val")

				if (now === before.attribute(childNamed(before, nodes.before, local), "w:val")) continue

				const target = now === undefined ? undefined : paragraphStyle ? this.paragraphStyleName(now) : this.characterStyleName(now)

				if (now !== undefined && target === undefined) throw new OdtWriteRefusal("styles", `the style ${id}'s ${local}`)

				const written = styleAttribute(namespaces, element, attribute)

				start = retag(
					start,
					written.name,
					written.present === true,
					target === undefined ? "" : `${start.includes(written.declare) ? "" : written.declare} ${written.name}="${esc(target)}"`
				)
			}

			if (kept?.master !== undefined) {
				const written = styleAttribute(namespaces, element, "master-page-name")

				start = retag(
					start,
					written.name,
					written.present === true,
					`${start.includes(written.declare) ? "" : written.declare} ${written.name}="${esc(kept.master)}"`
				)
			}

			this.styles.replacements.push({
				start: document.start(element),
				end: document.end(element),
				text: `${start}${children}</${document.name(element)}>`
			})
		}
	}

	// The paragraph styles the edit left as they were that have to state more, the ones they are based on giving them
	// something else now (partsOverBase), or tab stops elsewhere (movesTabs).
	private *restatedStyles(): Generator<[string, { before: number; after: number }]> {
		const { chains, sourceChains } = this.context

		if (sourceChains === undefined) return

		for (const { name } of this.plan.sheet.commonStyles("paragraph")) {
			const before = sourceChains.node(name)
			const after = chains.node(name)

			if (before < 0 || after < 0 || this.doc.changedStyles.has(name)) continue

			const base = chains.basedOn(name)

			if ((base !== undefined && this.partsOverBase(name, base, base).size > 0) || this.movesTabs(name))
				yield [name, { before, after }]
		}
	}

	// What the source's paragraph style `id` leaves out of a property ODF has in parts and its w:style whole (its indents,
	// its borders, its widows and orphans), where the style it is based on (`base`, `was` before the edit) gives another
	// than it did, and the page break before it that one gives now in the place of its own after it (undefined to remove).
	private partsOverBase(id: string, was: string | undefined, base: string | undefined): Map<string, string | undefined> {
		const own = this.plan.sheet.commonStyle("paragraph", id)?.properties.get("paragraph")?.attributes
		const out = new Map<string, string | undefined>()

		const { chains, sourceChains } = this.context

		if (own === undefined || sourceChains === undefined) return out

		// The translation says none before a style with one after it (ownParagraph in styles.ts).
		if (own.has("fo:break-after") && !own.has("fo:break-before") && this.styleBreaks(id) === true) {
			if (own.get("fo:break-after") === "page") this.unbroken.add(id)

			out.set("fo:break-before", "page").set("fo:break-after", undefined)
		}

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const shown = this.resolver.resolve("paragraph", id, "styles").properties("paragraph").attributes

		for (const [local, parts] of STYLE_PARTS) {
			if (!parts.some(([, names]) => names.some(([name]) => own.has(name)))) continue

			for (const [part, names] of parts) {
				const before = partOf(sourceChains.inherited(was), local, part)
				const now = partOf(chains.inherited(base), local, part)

				if (before === now || partOf(chains.paragraph(id).pPr, local, part) === now) continue

				for (const [name, none] of names) {
					const value = shown.get(name) ?? none

					if (value !== undefined && !own.has(name)) out.set(name, value)
				}
			}
		}

		return out
	}

	// Common styles of the source that ask for no page break after them any more (keptOverBase).
	private readonly unbroken = new Set<string>()

	// What the paragraph style `name` has from the style it was based on that no WordprocessingML style says (a page break
	// after it, a drop cap, a page style), stated where its new `base` gives another.
	private keptOverBase(
		name: string,
		base: string | undefined
	): {
		readonly attributes: ReadonlyMap<string, string | undefined>
		readonly dropCap: string | undefined
		readonly master: string | undefined
	} {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const parent = base === undefined ? undefined : this.paragraphStyleName(base)
		const own = this.plan.sheet.commonStyle("paragraph", name)?.properties.get("paragraph")
		const was = this.resolver.resolve("paragraph", name, "styles").properties("paragraph")
		const now = this.resolver.resolve("paragraph", parent, "styles").properties("paragraph")
		const attributes = new Map<string, string | undefined>()
		const breaks = was.attributes.get("fo:break-after") === "page"

		// Its own is partsOverBase's.
		if (own?.attributes.has("fo:break-before") !== true && own?.attributes.has("fo:break-after") !== true) {
			// The page break before it, which its paragraphs then show, leaves it none after it. The edit may have based the new
			// base on another too, which then says of one after it what it did.
			if (base !== undefined && this.styleBreaks(base) === true) {
				if (breaks) {
					attributes.set("fo:break-before", "page")
					this.unbroken.add(name)
				}
			} else if (breaks !== (now.attributes.get("fo:break-after") === "page"))
				attributes.set("fo:break-after", breaks ? "page" : "auto")
		}

		const cap = (children: readonly OdfElement[]): OdfElement | undefined => children.find(child => child.name === "style:drop-cap")
		const capOf = (children: readonly OdfElement[]): string => JSON.stringify(dropCapOf(children)) ?? ""
		const drop = cap(was.children)
		const dropCap =
			cap(own?.children ?? []) !== undefined || capOf(was.children) === capOf(now.children)
				? undefined
				: drop === undefined
					? NO_DROP_CAP
					: elementMarkup(drop)
		const starts = this.styleMaster("paragraph", name)

		return { attributes, dropCap, master: starts === this.styleMaster("paragraph", parent) ? undefined : starts }
	}

	private styleElement(document: XmlDocument, namespaces: Namespaces, within: string, family: string, name: string): number {
		const root = document.documentElement()

		for (let container = document.firstChildElement(root); container >= 0; container = document.nextSiblingElement(container)) {
			if (elementName(document, namespaces, container) !== within) continue

			for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
				if (
					elementName(document, namespaces, child) === "style:style" &&
					attributeOf(document, namespaces, child, "style:family") === family &&
					attributeOf(document, namespaces, child, "style:name") === name
				)
					return child
			}
		}

		return -1
	}

	// List definitions the edit changed: each list style made from one (by its w:num) has its changed levels
	// rewritten, its name and other levels kept (Part 3 §16.32 to §16.35; the outline style's §16.36, §16.37).
	private changedListStyles(): void {
		const doc = this.doc

		if (doc.changedLists.size === 0) return

		const before = this.plan.translatedXml("word/numbering.xml")
		const after = this.plan.editedXml("word/numbering.xml")

		if (before === undefined || after === undefined) return

		const styles = new Map<string, Set<string>>()
		const root = before.documentElement()

		for (let child = before.firstChildElement(root); child >= 0; child = before.nextSiblingElement(child)) {
			if (before.localName(child) !== "num") continue

			const abstract = before.attribute(childNamed(before, child, "abstractNumId"), "w:val") ?? ""

			if (!doc.changedLists.has(abstract)) continue

			const known = this.plan.translation.numbering.get(Number(before.attribute(child, "w:numId") ?? ""))

			if (known === undefined) continue

			const key = `${known.scope}\u0000${known.style}`
			const set = styles.get(abstract) ?? new Set<string>()

			set.add(key)
			styles.set(abstract, set)
		}

		for (const [abstract, nodes] of doc.changedLists) {
			const levels = (document: XmlDocument, node: number): Map<string, number> => {
				const out = new Map<string, number>()

				for (let level = document.firstChildElement(node); level >= 0; level = document.nextSiblingElement(level)) {
					if (document.localName(level) === "lvl") out.set(document.attribute(level, "w:ilvl") ?? "0", level)
					else if (
						document.localName(level) !== "multiLevelType" &&
						document.localName(level) !== "nsid" &&
						document.localName(level) !== "tmpl"
					) {
						const twin = childNamed(before, nodes.before, document.localName(level))

						if (twin < 0 || canonicalElement(before, twin) !== canonicalElement(document, level)) {
							throw new OdtWriteRefusal("numbering", `the list definition's ${document.localName(level)}`)
						}
					}
				}

				return out
			}
			const was = levels(before, nodes.before)
			const now = levels(after, nodes.after)
			const changed: string[] = []

			for (const ilvl of new Set([...was.keys(), ...now.keys()])) {
				const old = was.get(ilvl)
				const level = now.get(ilvl)

				if (level === undefined) throw new OdtWriteRefusal("numbering", "a list level the edit removed")
				if (old === undefined || canonicalElement(before, old) !== canonicalElement(after, level)) changed.push(ilvl)
			}

			for (const key of styles.get(abstract) ?? []) {
				const [scope, name] = key.split("\u0000") as ["styles" | "content", string]
				const outline = name === "\u0000outline" || name === ""
				const stream = scope === "styles" || outline ? this.styles : this.content
				const document = scope === "styles" || outline ? this.plan.stylesDocument : this.plan.prologueDocument
				const element = this.listStyleElement(document, outline ? undefined : name)

				if (element < 0) throw new OdtWriteRefusal("numbering", `the list style ${name} the translation read`)

				const namespaces = new Namespaces(document)
				const at = new Map<number, number>()

				for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
					at.set(Number(attributeOf(document, namespaces, child, "text:level") ?? "0"), child)
				}

				for (const ilvl of changed) {
					const markup = levelStyle(
						after,
						now.get(ilvl) ?? -1,
						{ face: family => this.face(family, stream) },
						outline ? "text:outline-level-style" : "text:list-level-style",
						{ stops: true }
					)

					if (markup === undefined) throw new OdtWriteRefusal("numbering", `list level ${Number(ilvl) + 1} as it is now`)
					if (markup === "") continue

					const text = markup.replace(/^<([^\s>]+)/u, `<$1${stream.declarations}`)
					const source = at.get(Number(ilvl) + 1)

					if (source !== undefined)
						stream.replacements.push({ start: document.start(source), end: document.end(source), text, segment: -1 })
					else {
						if (document.isSelfClosing(element)) throw new OdtWriteRefusal("numbering", "a level added to an empty list style")

						stream.replacements.push({
							start: document.contentEnd(element),
							end: document.contentEnd(element),
							text,
							segment: -1
						})
					}
				}
			}
		}
	}

	// A list style by name (the outline style when undefined) in office:styles or office:automatic-styles.
	private listStyleElement(document: XmlDocument, name: string | undefined): number {
		const namespaces = new Namespaces(document)
		const root = document.documentElement()

		for (let container = document.firstChildElement(root); container >= 0; container = document.nextSiblingElement(container)) {
			const element = elementName(document, namespaces, container)

			if (element !== "office:styles" && element !== "office:automatic-styles") continue

			for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
				const local = elementName(document, namespaces, child)

				if (
					name === undefined
						? local === "text:outline-style"
						: local === "text:list-style" && attributeOf(document, namespaces, child, "style:name") === name
				)
					return child
			}
		}

		return -1
	}

	// Whether the break ending a source section and the one ending an edited section have parted: text only one place of
	// each body holds now stands on the break's other side, or the paragraphs around it are one. (A paragraph moved
	// across a break reads the same as the break moved.)
	private breakMoves(before: readonly number[], after: readonly number[]): (section: number, edited: number) => boolean {
		const { tBody, eBody, tBlocks, eBlocks } = this.doc
		const was = blockTexts(tBody, tBlocks)
		const now = blockTexts(eBody, eBlocks)
		const match = matchBlocks(was, now)
		const count = (texts: readonly string[]): Map<string, number> => {
			const counts = new Map<string, number>()

			for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1)

			return counts
		}
		const tCount = count(was)
		const eCount = count(now)
		// The last edited place of what stands up to each source block, and the first of what stands after it.
		const upTo = new Int32Array(was.length).fill(-1)
		const past = new Int32Array(was.length).fill(now.length)
		const placeOf = (t: number): number => (tCount.get(was[t] ?? "") === 1 && eCount.get(was[t] ?? "") === 1 ? (match[t] ?? -1) : -1)

		for (let t = 0; t < was.length; t++) upTo[t] = Math.max(t === 0 ? -1 : (upTo[t - 1] ?? -1), placeOf(t))
		for (let t = was.length - 2; t >= 0; t--) past[t] = placeOf(t + 1) >= 0 ? placeOf(t + 1) : (past[t + 1] ?? now.length)

		const joined = (t: number): boolean => {
			const next = tBlocks[t + 1]

			if (next === undefined || (match[t] ?? -1) >= 0 || (match[t + 1] ?? -1) >= 0 || tBody.localName(next) !== "p") return false

			const first = tBody.textContent(tBlocks[t] ?? -1)
			const second = tBody.textContent(next)

			return (
				first !== "" &&
				second !== "" &&
				eBlocks.slice((upTo[t] ?? -1) + 1, past[t]).some(block => {
					const text = eBody.localName(block) === "p" ? eBody.textContent(block) : ""

					return text.length >= first.length + second.length && text.startsWith(first) && text.endsWith(second)
				})
			)
		}
		// Each section's ending block (-1: the body's own w:sectPr, which stays the last).
		const endings = (document: XmlDocument, blocks: readonly number[], sections: readonly number[]): number[] => {
			const index = new Map(blocks.map((block, k) => [block, k]))

			return sections.map(section => index.get(document.parent(document.parent(section))) ?? -1)
		}
		const tEnds = endings(tBody, tBlocks, before)
		const eEnds = endings(eBody, eBlocks, after)
		const gone = tEnds.map(t => t >= 0 && joined(t))

		return (section, edited) => {
			const t = tEnds[section] ?? -1
			const e = eEnds[edited] ?? -1

			return t >= 0 && e >= 0 && (gone[section] === true || (upTo[t] ?? -1) > e || (past[t] ?? 0) <= e)
		}
	}

	// As many sections as before, one starting elsewhere: each keeps its page style, which its new first block starts,
	// with the headers and footers it took from one joined to it. False where one shows others than its own: that break
	// is one removed and another added.
	private movedSections(
		before: readonly number[],
		after: readonly number[],
		references: SectionReferences,
		moved: (section: number, edited: number) => boolean
	): boolean {
		const doc = this.doc
		const { tBody, eBody, tBlocks, eBlocks } = doc
		const sections = this.plan.translation.sections
		const keeps = before.every((node, k) => {
			const shown = references(eBody, after[k] ?? -1)

			return [...references(tBody, node)].every(([key, reference]) => shown.get(key) === reference)
		})

		if (!keeps) return false

		const blockAfter = (document: XmlDocument, blocks: readonly number[], sectPr: number): number =>
			blocks[blocks.indexOf(document.parent(document.parent(sectPr))) + 1] ?? -1

		before.forEach((node, k) => {
			const section = sections[k]
			const edited = after[k] ?? -1
			const starts = k > 0 && moved(k - 1, k - 1)
			const regions = this.regionsTaken(node, edited)

			if (!starts && regions.length === 0) return

			const start = k === 0 ? (eBlocks[0] ?? -1) : blockAfter(eBody, eBlocks, after[k - 1] ?? -1)

			doc.repaged = true

			if (section === undefined || start < 0 || startsContinuous(tBody, node) || startsContinuous(eBody, edited))
				throw new OdtWriteRefusal("sections", "a section break moved where no page style starts")

			this.sectionRegions.set(edited, regions)
			doc.masters.set(start, regions.length === 0 ? (section.start ?? section.master) : this.startingAt(section, regions))
			doc.forced.add(start)
			this.pageChanged = true

			if (!starts) return

			const number = pageStart(eBody, edited)
			const source = blockAfter(tBody, tBlocks, before[k - 1] ?? -1)

			if (number !== undefined) doc.pageNumbers.set(start, number)
			if (source >= 0) doc.unstarted.set(source, pageStart(tBody, node) !== undefined)
		})

		return true
	}

	// Whether edited section `e`, between the ones source sections `k` and `k` + 1 are paired with, is a part of `k`: its
	// first paragraph is one of `k`'s last paragraph alone, or else it is set up more as `k` is than as `k` + 1.
	private splitsSection(
		before: readonly number[],
		after: readonly number[],
		k: number,
		e: number,
		match: readonly number[],
		references: SectionReferences,
		moved: (section: number, edited: number) => boolean
	): boolean {
		const { tBody, eBody, tBlocks, eBlocks } = this.doc
		const end = tBlocks.indexOf(tBody.parent(tBody.parent(before[k] ?? -1)))
		const start = eBlocks.indexOf(eBody.parent(eBody.parent(after[e - 1] ?? -1))) + 1

		if (e >= after.length || match.includes(e) || end < 0 || start <= 0 || moved(k, e)) return false

		const text = eBody.textContent(eBlocks[start] ?? -1)
		const [own, next] = [end, end + 1].map(block => tBody.textContent(tBlocks[block] ?? -1).includes(text))

		if (text !== "" && own !== next) return own === true

		// What it has unlike a source section, of what the parts of a split one share.
		const setup = (document: XmlDocument, sectPr: number): string[] => {
			const out = [...references(document, sectPr)].map(([key, story]) => `${key} ${story}`)

			for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child))
				if (!SPLIT_SETUP.has(document.localName(child))) out.push(canonicalElement(document, child))

			return out
		}
		const now = setup(eBody, after[e] ?? -1)
		const unlike = (section: number): number => {
			const was = setup(tBody, before[section] ?? -1)

			return now.filter(item => !was.includes(item)).length + was.filter(item => !now.includes(item)).length
		}

		return unlike(k) < unlike(k + 1)
	}

	// Section breaks the edit added or removed (Part 3 §16.9: a page style starts where a paragraph's style names a
	// master page). An added break: the paragraph after it starts a copy of its section's master page (ODF has no
	// section break within one page style); a removed one: the paragraph after it names none, and the joined section,
	// set up as the later one (ECMA-376 Part 1 §17.6.18), starts at that one's. Returns the sections both have, paired,
	// for their page setup. `references`: each section's header and footer references, inherited ones too; `moved`:
	// breakMoves.
	private sectionBreaks(
		before: readonly number[],
		after: readonly number[],
		references: SectionReferences,
		moved: (section: number, edited: number) => boolean
	): { before: number[]; after: number[]; layouts: SectionLayout[]; split: Set<number> } {
		const doc = this.doc
		const sections = this.plan.translation.sections
		// Sections pair by where each ends: the source's ending paragraph's place in the edit (through the blocks'
		// texts matched in order, from the nearest matched block before it), aligned with the edit's ending paragraphs
		// at the least distance, in order. Page setup changes the sections' own properties, edits a few paragraphs'
		// texts; neither moves a section's end. The body's own sectPr pairs with the other's (below).
		const blocks = matchBlocks(blockTexts(doc.tBody, doc.tBlocks), blockTexts(doc.eBody, doc.eBlocks))
		const eIndex = new Map(doc.eBlocks.map((block, k) => [block, k]))
		const tIndex = new Map(doc.tBlocks.map((block, k) => [block, k]))
		const inBody = (document: XmlDocument, node: number): boolean => document.localName(document.parent(node)) === "body"
		const sources = before.map((_node, k) => k).filter(k => !inBody(doc.tBody, before[k] ?? -1))
		const targets = after.map((_node, k) => k).filter(k => !inBody(doc.eBody, after[k] ?? -1))
		// Where a source section's end should be: from the nearest matched block before it and the nearest after it.
		const expectedAt = sources.map(k => {
			const i = tIndex.get(doc.tBody.parent(doc.tBody.parent(before[k] ?? -1))) ?? 0
			const out: number[] = []

			for (let back = i; back >= 0; back--) {
				const j = blocks[back] ?? -1

				if (j >= 0) {
					out.push(j + (i - back))
					break
				}
			}

			for (let ahead = i + 1; ahead < doc.tBlocks.length; ahead++) {
				const j = blocks[ahead] ?? -1

				if (j >= 0) {
					out.push(j - (ahead - i))
					break
				}
			}

			return out.length === 0 ? [i] : out
		})
		// The header and footer parts a section names: a section keeps its own (a new one copies or inherits them).
		const parts = (document: XmlDocument, sectPr: number): string => {
			const ids: string[] = []

			for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				if (local === "headerReference" || local === "footerReference") ids.push(document.attribute(child, "r:id") ?? "")
			}

			return ids.sort().join(" ")
		}
		// A section's own properties, in one form.
		const properties = (document: XmlDocument, sectPr: number): string => {
			let out = ""

			for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				// A new page is where a section starts without a w:type.
				if (local === "type" && document.attribute(child, "w:val") === "nextPage") continue
				if (local !== "headerReference" && local !== "footerReference" && !NOTE_PROPERTIES.has(local))
					out += canonicalElement(document, child)
			}

			return out
		}
		const distance = (a: number, b: number): number => {
			// Dearer than skipping both.
			if (moved(sources[a] ?? -1, targets[b] ?? -1)) return 3 * skip

			const was = parts(doc.tBody, before[sources[a] ?? -1] ?? -1)
			const now = parts(doc.eBody, after[targets[b] ?? -1] ?? -1)

			// The paragraph ending it as it was (its section's own break, a new one beside it) pairs first.
			const same = equalBytes(
				doc.tBody.raw(doc.tBody.parent(doc.tBody.parent(before[sources[a] ?? -1] ?? -1))),
				doc.eBody.raw(doc.eBody.parent(doc.eBody.parent(after[targets[b] ?? -1] ?? -1)))
			)

			return (
				(same ? 0 : minOf((expectedAt[a] ?? [0]).map(place => Math.abs((at[b] ?? 0) - place))) + 1) +
				(was !== "" && now !== "" && was !== now ? 1.5 : 0) +
				// At like places, the one set up as it was.
				(properties(doc.tBody, before[sources[a] ?? -1] ?? -1) === properties(doc.eBody, after[targets[b] ?? -1] ?? -1) ? 0 : 0.25)
			)
		}
		const at = targets.map(e => eIndex.get(doc.eBody.parent(doc.eBody.parent(after[e] ?? -1))) ?? 0)
		// Least total distance, skipping an edit's section (added) or a source's (removed) at a cost past any move.
		const skip = doc.eBlocks.length + doc.tBlocks.length + 1
		const width = targets.length + 1
		const cost = new Float64Array((sources.length + 1) * width)

		for (let a = sources.length; a >= 0; a--) {
			for (let b = targets.length; b >= 0; b--) {
				if (a === sources.length && b === targets.length) continue

				let best = Infinity

				if (a < sources.length && b < targets.length) best = distance(a, b) + (cost[(a + 1) * width + b + 1] ?? 0)
				if (a < sources.length) best = Math.min(best, skip + (cost[(a + 1) * width + b] ?? 0))
				if (b < targets.length) best = Math.min(best, skip + (cost[a * width + b + 1] ?? 0))

				cost[a * width + b] = best
			}
		}

		const match = before.map(() => -1)

		for (let a = 0, b = 0; a < sources.length && b < targets.length;) {
			const here = cost[a * width + b] ?? 0
			const pair = distance(a, b) + (cost[(a + 1) * width + b + 1] ?? 0)

			// Of a section split in two the later part ends where it did: the earlier one is the new one.
			if (here === skip + (cost[a * width + b + 1] ?? 0)) b++
			else if (here === pair) {
				match[sources[a] ?? -1] = targets[b] ?? -1
				a++
				b++
			} else a++
		}

		const lastBefore = before.length - 1
		const lastAfter = after.length - 1

		// The last sections pair whatever their setup (a page set up anew is the page setup's to write).
		if (doc.tSection >= 0 && doc.eSection >= 0 && before[lastBefore] === doc.tSection && after[lastAfter] === doc.eSection) {
			for (let k = 0; k < match.length; k++) if (match[k] === lastAfter) match[k] = -1

			match[lastBefore] = lastAfter
		}

		// A break in the last paragraph of a section leaves the part after it to that section, not to the next one.
		for (let k = 0; k + 1 < match.length; k++) {
			while ((match[k] ?? -1) >= 0 && this.splitsSection(before, after, k, (match[k] ?? -1) + 1, match, references, moved))
				match[k] = (match[k] ?? -1) + 1
		}

		const matched = new Set(match)

		matched.delete(-1)
		const paired = {
			before: [] as number[],
			after: [] as number[],
			layouts: [] as SectionLayout[],
			split: new Set<number>()
		}
		const paragraphOf = (document: XmlDocument, sectPr: number): number => document.parent(document.parent(sectPr))

		before.forEach((node, k) => {
			const e = match[k] ?? -1

			if (e >= 0) {
				paired.before.push(node)
				paired.after.push(after[e] ?? -1)
				paired.layouts.push(sections[k] ?? { master: "", layout: undefined, columned: false })

				return
			}

			// Removed: the block after the break, which the source's next section starts at, names no master page.
			const index = tIndex.get(paragraphOf(doc.tBody, node)) ?? -1
			const next = index < 0 ? undefined : doc.tBlocks[index + 1]

			if (next === undefined) throw new OdtWriteRefusal("sections", "a removed section break the writer cannot place")

			doc.unstarted.set(next, pageStart(doc.tBody, before[k + 1] ?? -1) !== undefined)
		})

		// The section each run of removed breaks joined to the first one kept after them.
		const shown = (section: number): string => `${properties(doc.tBody, section)}${[...references(doc.tBody, section)].sort().join("")}`

		for (let first = 0; first < before.length; first++) {
			if ((match[first] ?? -1) >= 0) continue

			let last = first

			while (last < before.length && (match[last] ?? -1) < 0) last++

			const was = sections[first]
			const now = sections[last]
			const joined = match[last] ?? -1

			if (was === undefined || now === undefined || joined < 0)
				throw new OdtWriteRefusal("sections", "a removed section break the writer cannot place")

			// Pages alike, on one page layout, stay the first one's.
			const alike = was.layout === now.layout && shown(before[first] ?? -1) === shown(before[last] ?? -1)
			let previous = joined - 1

			while (previous >= 0 && !matched.has(previous)) previous--

			const start = doc.eBlocks[previous < 0 ? 0 : (eIndex.get(paragraphOf(doc.eBody, after[previous] ?? -1)) ?? -1) + 1]

			if (start === undefined) throw new OdtWriteRefusal("sections", "a section starting where no block starts")

			// The document's first block may name none (the default page style's).
			if (alike) {
				if (first > 0) doc.masters.set(start, was.start ?? was.master)
			} else {
				const section = after[joined] ?? -1
				const regions = this.regionsTaken(before[last] ?? -1, section)
				// (Split again since, its first part has the restart.)
				const number = pageStart(doc.eBody, after[previous + 1] ?? -1)

				this.sectionRegions.set(section, regions)
				const named = now.start ?? now.master
				const kept = sections[first - 1]
				// Named again after a section on it, a master page without a first page of its own starts no section: a copy does.
				const again = number === undefined && named === now.master && kept !== undefined && (kept.start ?? kept.master) === named

				doc.masters.set(start, regions.length === 0 && !again ? named : this.startingAt(now, regions))
				doc.forced.add(start)
				this.pageChanged = true

				// Its page numbers start as the later section's, or go on where that one's do.
				if (number !== undefined || before.slice(first, last).some(node => pageStart(doc.tBody, node) !== undefined))
					doc.pageNumbers.set(start, number ?? "auto")
			}

			const pages = doc.masters.get(start) ?? was.start ?? was.master

			this.joinedPages.set(start, new Map(sections.slice(first, last + 1).map(section => [section.start ?? section.master, pages])))
			first = last
		}

		after.forEach((node, e) => {
			if (matched.has(e)) return

			const paragraph = paragraphOf(doc.eBody, node)
			const index = doc.eBlocks.indexOf(paragraph)
			const next = doc.eBlocks[index + 1]

			// A page style starts at a paragraph or a table (Part 3 style:master-page-name of either's style).
			if (index < 0 || next === undefined || (doc.eBody.localName(next) !== "p" && doc.eBody.localName(next) !== "tbl")) {
				throw new OdtWriteRefusal("sections", "a section break before something other than a paragraph or a table")
			}

			// The section the break splits is the next one both have: its master page, copied under a new name.
			const following = after.slice(e + 1).findIndex((_node, k) => matched.has(e + 1 + k))
			const source = following < 0 ? -1 : match.indexOf(e + 1 + following)
			const section = sections[source]

			if (section === undefined) throw new OdtWriteRefusal("sections", "a section break in a section the writer cannot place")

			const type = doc.eBody.attribute(childNamed(doc.eBody, node, "type"), "w:val") ?? "nextPage"

			// A page style starts on a new page: the next one, or the side a page style for one side only starts on
			// (style:page-usage), which the part before the break keeps from the section it splits.
			if (type !== "nextPage" && type !== masterStartType(this.plan.sheet, section.start ?? section.master))
				throw new OdtWriteRefusal("sections", `a ${type} section break (a page style starts on a new page)`)
			// Header and footer references the next section leaves out are the new one's (ECMA-376 Part 1 §17.10.5).
			const setup = (sectPr: number, references: boolean): string => {
				let out = ""

				for (let child = doc.eBody.firstChildElement(sectPr); child >= 0; child = doc.eBody.nextSiblingElement(child)) {
					const local = doc.eBody.localName(child)
					const reference = local === "headerReference" || local === "footerReference"

					// The page numbering's restart is the first part's: the second continues it.
					if (local === "pgNumType") continue
					if (reference === references && !(local === "type" && doc.eBody.attribute(child, "w:val") === "nextPage"))
						out += canonicalElement(doc.eBody, child)
				}

				return out
			}
			const nextSection = after[e + 1 + following] ?? -1

			if (
				(setup(nextSection, true) !== "" && setup(nextSection, true) !== setup(node, true)) ||
				childNamed(doc.eBody, nextSection, "pgNumType") >= 0
			) {
				throw new OdtWriteRefusal("sections", "a new section with headers unlike the one it splits")
			}

			paired.split.add(nextSection)

			// A second part that keeps a title page starts at the first-page master its chain begins with
			// (style:next-style-name, Part 3 §16.9), else at the page style the section continues in.
			const titled = childNamed(doc.eBody, nextSection, "titlePg") >= 0

			const split = titled && section.start !== undefined ? section.start : section.master
			const second = this.copyMaster(split)

			doc.masters.set(next, second)

			// It goes on with the page numbers, though it start at the paragraph the source's section restarts them at.
			if (pageStart(doc.tBody, before[source] ?? -1) !== undefined) doc.pageNumbers.set(next, "auto")

			// The part split off, set up apart from the source section (its page size, margins, columns), starts on
			// copies of its master pages on copies of their layouts set up so.
			const sourceSection = before[source] ?? -1
			const firstTitled =
				childNamed(doc.eBody, node, "titlePg") >= 0 && section.start !== undefined && section.start !== section.master
			const references = new Map<string, string>()

			for (let child = doc.eBody.firstChildElement(node); child >= 0; child = doc.eBody.nextSiblingElement(child)) {
				const local = doc.eBody.localName(child)

				if (local === "headerReference" || local === "footerReference")
					references.set(`${local}:${doc.eBody.attribute(child, "w:type") ?? "default"}`, canonicalElement(doc.eBody, child))
			}

			const patched = (master: string, own: boolean): { layout: string; patch: Replacement } | undefined => {
				const layout = this.plan.sheet.masterPages.get(master)?.pageLayout
				const shown = firstTitled ? new Map([...references].filter(([key]) => key.endsWith(":first") === own)) : references
				const patch = this.changedLayout(layout, sourceSection, node, shown)

				// Set up as the section was: it stays on the layout, which a page setup of the rest must then leave.
				if (patch === undefined && layout !== undefined) this.sharedLayouts.add(layout)

				return patch
			}
			const all = this.editedSections ?? after
			const at = all.indexOf(node)
			const previous = at <= 0 ? -1 : (all[at - 1] ?? -1)
			const previousParagraph = previous < 0 ? -1 : doc.eBody.parent(doc.eBody.parent(previous))
			const startsAt = previous < 0 ? (doc.eBlocks[0] ?? -1) : (doc.eBlocks[doc.eBlocks.indexOf(previousParagraph) + 1] ?? -1)

			doc.forced.add(next)
			doc.forced.add(paragraph)

			// A part split off before the section's first paragraph (that paragraph now starts the part after the
			// break): the paragraph the part starts at starts the section's page style the source's first one started.
			const sourceStarts =
				before.indexOf(sourceSection) <= 0
					? (doc.tBlocks[0] ?? -1)
					: (() => {
							const previous = before[before.indexOf(sourceSection) - 1] ?? -1
							const at =
								previous < 0 || this.inBodyLevel(doc.tBody, previous)
									? -1
									: doc.tBlocks.indexOf(doc.tBody.parent(doc.tBody.parent(previous)))

							return at < 0 ? -1 : (doc.tBlocks[at + 1] ?? -1)
						})()

			if (
				startsAt >= 0 &&
				sourceStarts >= 0 &&
				!doc.masters.has(startsAt) &&
				startsAt !== next &&
				sameBlock(doc.tBody, sourceStarts, doc.eBody, next)
			) {
				doc.masters.set(startsAt, section.start ?? section.master)
				doc.forced.add(startsAt)

				// The page numbering's restart stays with the part before the break.
				const number = pageStart(doc.eBody, node)

				if (number !== undefined) doc.pageNumbers.set(startsAt, number)
			}

			// Set up as the rest of the section: its pages are the rest's, whatever a page setup makes of those.
			if (setup(node, false) === setup(nextSection, false)) {
				this.followers.set(nextSection, startsAt)

				return
			}

			const pagesPatch = patched(section.master, false)
			const firstPatch = firstTitled && section.start !== undefined ? patched(section.start, true) : undefined

			if (pagesPatch !== undefined || firstPatch !== undefined) {
				if (startsAt < 0 || doc.masters.has(startsAt))
					throw new OdtWriteRefusal("sections", "a new section set up unlike the one it splits")

				this.pageChanged = true

				const pages = this.copyMaster(
					section.master,
					pagesPatch === undefined ? undefined : this.layoutCopy(pagesPatch.layout, pagesPatch.patch)
				)

				doc.masters.set(
					startsAt,
					firstTitled && section.start !== undefined
						? this.copyMaster(
								section.start,
								firstPatch === undefined ? undefined : this.layoutCopy(firstPatch.layout, firstPatch.patch),
								pages
							)
						: pages
				)
				doc.forced.add(startsAt)
			}

			doc.forced.add(next)
			doc.forced.add(paragraph)
		})

		return paired
	}

	// Page layout `layout` set up as edited section `after`, which starts on a copy of it, was from source section `before`;
	// undefined where that leaves it as it is.
	private changedLayout(
		layout: string | undefined,
		before: number,
		after: number,
		references: ReadonlyMap<string, string>
	): { layout: string; patch: Replacement } | undefined {
		if (layout === undefined) return undefined

		const spacers = this.spacers.length
		const patch = this.layoutPatch(this.doc.tBody, before, this.doc.eBody, after, layout, references, true)

		if (decodeUtf8(this.plan.stylesBytes.subarray(patch.start, patch.end)) !== patch.text) {
			// A spacing paragraph goes into the headers of every master page on the layout: a copy's has none.
			if (this.spacers.length > spacers)
				throw new OdtWriteRefusal("sections", "a header's or footer's spacing on a page layout other sections share")

			return { layout, patch }
		}

		this.spacers.length = spacers

		return undefined
	}

	// The edit's sections each on its own (WriteMode.eachSection): a section starts at the page style of the source's
	// section it is set up like, or at a copy of it set up as the section is, and what else named a page style names the
	// one in force, or none.
	private eachSection(before: readonly number[], after: readonly number[]): void {
		const doc = this.doc
		const { tBody, eBody, tBlocks, eBlocks } = doc
		const layouts = this.plan.translation.sections
		const source = sectionSetups(tBody, before)
		const edited = sectionSetups(eBody, after)

		const was = sectionSpans(tBody, before, block => doc.tIndex(block), tBlocks.length)
		const now = sectionSpans(eBody, after, block => doc.eIndex(block), eBlocks.length)
		// The source's block each edited one is, and the source's section each of its blocks is in.
		const origin = new Int32Array(eBlocks.length).fill(-1)
		const sectionOf = new Int32Array(tBlocks.length).fill(-1)
		const match = matchBlocks(doc.keys(tBody, tBlocks, false), doc.keys(eBody, eBlocks, true))

		for (let t = 0; t < match.length; t++) if ((match[t] ?? -1) >= 0) origin[match[t] ?? 0] = t

		was.forEach(({ from, to }, k) => sectionOf.fill(k, from, to))

		// The text:sections are the source's, in order.
		const columned = source.filter(section => section.continuous)
		const columns = edited.filter(section => section.continuous)

		if (columned.length !== columns.length)
			throw new OdtWriteRefusal("sections", "a section break in a section the writer cannot place")

		columns.forEach((section, index) => {
			const from = columned[index]
			const page = edited.slice(0, edited.indexOf(section)).findLast(other => !other.continuous)

			if (from === undefined || page === undefined)
				throw new OdtWriteRefusal("sections", "a section break in a section the writer cannot place")

			// It has no page of its own: its page's setup, and the rest as it was.
			const locals = new Set([from, section, page].flatMap(({ properties }) => [...properties.keys()]))
			const kept = [...locals].every(
				local =>
					local === "cols" ||
					section.properties.get(local) === page.properties.get(local) ||
					section.properties.get(local) === from.properties.get(local)
			)

			if (!kept || (section.titled !== from.titled && section.titled !== page.titled))
				throw new OdtWriteRefusal(
					"sections",
					"page setup of a section that shares its page (an ODF text:section has no page of its own)"
				)

			if (from.properties.get("cols") !== section.properties.get("cols"))
				this.sectionColumns(from.node, section.node, page.node, false)
		})

		// The page number each source section starts its pages at; written anew, its first block starts none unless told to.
		const numbers = source.map(section => (section.continuous ? undefined : pageStart(tBody, section.node)))
		const numbered = numbers.some(number => number !== undefined)

		was.forEach(({ from }, k) => {
			const block = tBlocks[from]

			if (block !== undefined && (match[from] ?? -1) < 0) doc.unstarted.set(block, numbers[k] !== undefined)
		})

		// Whether a source block starts its section, and the page style it names: one that does starts it, or breaks the page.
		const starts = (t: number): boolean => was[sectionOf[t] ?? -1]?.from === t
		const names = (t: number): string => {
			const block = tBlocks[t] ?? -1

			return starts(t) || breaksPageBefore(tBody, block) || capBefore(tBody, block) >= 0 ? this.masterNamed(t) : ""
		}
		// Whether the source breaks a page within a section by naming its page style again.
		const breaksByName = tBlocks.some((_block, t) => !starts(t) && names(t) !== "")
		// The page style in force, by the name the last section starts at.
		let inForce: string | undefined
		// The same by what they show: the headers and footers alone may have changed a block that ends a section.
		const shownFrom = Int32Array.from(origin)

		if (this.mode.regional === true)
			matchBlocks(blockTexts(tBody, tBlocks), blockTexts(eBody, eBlocks)).forEach((e, t) => {
				if (e >= 0 && (shownFrom[e] ?? 0) < 0) shownFrom[e] = t
			})

		// The source's sections an edited one's blocks (those on its pages) that are the source's are in, in order.
		const partsOf = (e: number): ReadonlySet<number> => {
			const next = edited.findIndex((other, k) => k > e && !other.continuous)
			const to = next < 0 ? eBlocks.length : (now[next]?.from ?? eBlocks.length)
			const parts = new Set<number>()

			for (let k = now[e]?.from ?? to; k < to; k++) parts.add(sectionOf[shownFrom[k] ?? -1] ?? -1)

			parts.delete(-1)

			return parts
		}
		// The first of those.
		const nearOf = (e: number): number => partsOf(e).values().next().value ?? -1
		// The source's section an edited one is most like, the nearest one of those alike: one of its own before others, of
		// two joined the one it starts as.
		const likeOf = (section: SectionSetup, e: number): number => {
			const parts = partsOf(e)
			const near = nearOf(e)
			const steps = (candidate: SectionSetup, k: number): number => {
				const distance = near < 0 ? 0 : Math.abs(k - near)

				if (this.mode.regional !== true) return distance
				// One for the other side of the paper is as unlike as one set up otherwise.
				if (candidate.start !== section.start && section.start !== "nextPage") return distance + source.length + 1
				// One ending where another did, breaks moved: that one's page style shows what this does. (One linked to the section
				// before it names no header or footer.)
				if (
					candidate.start === section.start &&
					candidate.titled === section.titled &&
					candidate.named === section.named &&
					(section.named !== "" || rebroken()) &&
					sameReferences(candidate.references, section.references)
				)
					return parts.has(k) ? -2 : distance / source.length - 1
				if (!parts.has(k)) return distance

				return candidate.start === section.start ? 0 : 0.5
			}
			let least = Infinity
			let like = -1

			source.forEach((candidate, k) => {
				const cost = candidate.continuous
					? Infinity
					: unlike(candidate, section, layouts[k], this.mode.regional === true) + steps(candidate, k) / (source.length + 1)

				if (cost < least) [least, like] = [cost, k]
			})

			return like
		}

		if (this.mode.regional === true) {
			// What each of the source's is in the edit (heldSections): its last part where it was broken.
			const match = before.map((_node, k) =>
				source[k]?.continuous === true ? after.indexOf(columns[columned.indexOf(source[k])]?.node ?? -1) : -1
			)
			const references: SectionReferences = (document, sectPr) =>
				(document === tBody ? source : edited).find(section => section.node === sectPr)?.references ?? NO_REFERENCES

			edited.forEach((section, e) => {
				const near = section.continuous ? -1 : nearOf(e)

				if (source[near]?.continuous === false) match[near] = e
			})
			source.forEach((section, k) => {
				if (section.continuous) return

				// The text:section after it is the source's.
				if (source[k + 1]?.continuous === true && edited[(match[k + 1] ?? 0) - 1]?.continuous === false)
					match[k] = (match[k + 1] ?? 0) - 1
				else
					while (
						(match[k] ?? -1) >= 0 &&
						this.splitsSection(before, after, k, (match[k] ?? -1) + 1, match, references, () => false)
					)
						match[k] = (match[k] ?? -1) + 1
			})

			const pairs = new Map(before.map((node, k) => [node, after[match[k] ?? -1] ?? -1]))

			this.sectionPairs = pairs
		}

		let moved: boolean | undefined
		// Whether the edit's section breaks are others than the source's.
		const rebroken = (): boolean => {
			if (moved === undefined) {
				const parted = this.breakMoves(before, after)

				moved = edited.length !== source.length || source.some((_section, k) => parted(k, k))
			}

			return moved
		}
		const regional =
			this.mode.regional === true
				? this.sectionPages(
						source,
						edited.map((section, e) => ({ section, like: section.continuous ? -1 : likeOf(section, e), parts: partsOf(e) }))
					)
				: undefined

		edited.forEach((section, e) => {
			if (section.continuous) return

			const from = now[e]?.from ?? -1
			const start = eBlocks[from]
			const next = edited.findIndex((other, k) => k > e && !other.continuous)
			const to = next < 0 ? eBlocks.length : (now[next]?.from ?? eBlocks.length)

			// Nothing is left of the last one: what is written ends with the section before it.
			if (start === undefined && e > 0 && e === edited.length - 1) return

			// A page style starts at a paragraph or a table (Part 3 style:master-page-name of either's style).
			if (start === undefined || (eBody.localName(start) !== "p" && eBody.localName(start) !== "tbl"))
				throw new OdtWriteRefusal("sections", "a section break before something other than a paragraph or a table")

			const like = likeOf(section, e)
			const base = source[like]
			const page = layouts[like]

			if (base === undefined || page === undefined)
				throw new OdtWriteRefusal("sections", "a new section set up unlike the one it splits")

			// A first page of its own starts the page style's chain (style:next-style-name, Part 3 §16.9).
			const own = regional?.[e]
			const first = (own === undefined ? section.titled && page.start !== page.master : own.first !== undefined)
				? page.start
				: undefined
			const shown = (own: boolean): ReadonlyMap<string, string> =>
				new Map(
					[...section.references]
						.filter(([key]) => first === undefined || key.endsWith(":first") === own)
						.map(([key, id]) => [key.replace(":", "Reference:"), id])
				)
			const regions = own === undefined ? this.regionsOf(section.references, base.references, section.titled) : []
			const alike =
				own !== undefined ||
				(regions.length === 0 && PAGE_SETUP.every(local => base.properties.get(local) === section.properties.get(local)))
			const setUp = (master: string, own: boolean): ReturnType<OdtWrite["changedLayout"]> =>
				alike
					? undefined
					: this.changedLayout(this.plan.sheet.masterPages.get(master)?.pageLayout, base.node, section.node, shown(own))
			const pages = setUp(page.master, false)
			const opening = first === undefined ? undefined : setUp(first, true)
			const number = pageStart(eBody, section.node)
			let name = first ?? page.master
			// It starts on the side its page style does (style:page-usage). A new section starts on the next page, which on such
			// a page style is that side (as does one that new breaks beside deleted ones left on it).
			const side = masterStartType(this.plan.sheet, name)
			const started = starts(origin[from] ?? -1) ? source[sectionOf[origin[from] ?? -1] ?? -1] : undefined
			const added = started === undefined && edited.length > source.length

			if (
				section.start !== side &&
				!((added || (own !== undefined && (started === undefined || rebroken()))) && section.start === "nextPage")
			)
				throw new OdtWriteRefusal("sections", `a ${section.start} section start`)

			// The page style in force named again only breaks the page: a copy of it starts the section.
			if (
				own === undefined &&
				(pages !== undefined || opening !== undefined || regions.length > 0 || (name === inForce && number === undefined))
			) {
				name = this.startingAt(
					{ master: page.master, start: first },
					regions,
					pages === undefined ? undefined : this.layoutCopy(pages.layout, pages.patch),
					opening === undefined ? undefined : this.layoutCopy(opening.layout, opening.patch)
				)
				this.pageChanged = true
			}

			// Tables that follow the page keep the widths they show on another.
			if (own !== undefined && !this.pageChanged) {
				const width = textWidthOf(eBody, section.node)

				for (let k = from; k < to && !this.pageChanged; k++) {
					const was = source[sectionOf[origin[k] ?? -1] ?? -1]

					this.pageChanged = was !== undefined && textWidthOf(tBody, was.node) !== width
				}
			}
			if (own !== undefined) name = this.regionalStart(own, page, base, section, number !== undefined, inForce)

			inForce = name

			// What a block breaking a page in the section names: a page style with a first page would start anew.
			const within = first === undefined ? name : ""

			for (let k = from; k < to; k++) {
				const broken = within === "" || this.goesOnPage(k) ? "" : within
				const block = eBlocks[k] ?? -1
				const t = origin[k] ?? -1
				const named = t < 0 ? "" : names(t)
				const started = t >= 0 && starts(t) ? numbers[sectionOf[t] ?? -1] : undefined
				const breaks = breaksPageBefore(eBody, block)

				if (k === from) {
					// The document's first block may name none (the default page style's).
					const plain = k === 0 && number === undefined && name === firstMasterName(this.plan.sheet)

					if (t >= 0 && started === number && (named === name || (plain && named === ""))) continue

					doc.masters.set(block, plain ? "" : name)

					if (number !== undefined || numbered) doc.pageNumbers.set(block, number ?? "auto")
				} else if (t < 0) {
					// Written anew, maybe from a block that broke the page by naming the page style in force.
					if (!breaks || !breaksByName) continue

					doc.masters.set(block, broken)

					// (It may be written from one that restarts the page numbers.)
					if (numbered) doc.pageNumbers.set(block, "auto")
				} else {
					if (named === "" || (breaks && named === broken && started === undefined)) continue

					doc.masters.set(block, breaks ? broken : "")

					if (started !== undefined) doc.pageNumbers.set(block, "auto")
				}

				doc.forced.add(block)
			}
		})
	}

	// --- Page styles written with their headers and footers (WriteMode.regional) ---

	// Those the write makes or writes anew, in order.
	private readonly pageStyles: PageStyle[] = []
	// The page style each kind of section (SectionPages.key) starts at.
	private readonly startsOf = new Map<string, string>()
	private readonly recolumned = new Set<number>()
	// The page layouts those written anew in place set up, their own.
	private readonly layoutsInPlace = new Set<string>()

	// Whether the edit gave its sections other headers and footers: one shows one made in it, or each is where it was and
	// shows others (a section joined to another shows that one's, which its page style is copied with).
	private regionsEdited(before: readonly number[], after: readonly number[]): boolean {
		const { doc, plan } = this

		// Neither its sections nor a header or footer changed.
		if (
			before.length === after.length &&
			before.every((node, k) => equalBytes(doc.tBody.raw(node), doc.eBody.raw(after[k] ?? -1))) &&
			![...plan.edits.parts.keys()].some(name => /^word\/(?:header|footer)/u.test(name))
		)
			return false

		const source = sectionSetups(doc.tBody, before)
		const edited = sectionSetups(doc.eBody, after)
		const even = this.evenAndOdd(true)
		const shown = edited.map(section => this.shownStories(section.references))
		const made = edited.some(
			(section, k) =>
				!section.continuous &&
				[...(shown[k] ?? [])].some(
					([key, story]) =>
						story !== "blank" &&
						story.part !== undefined &&
						(!key.endsWith(":first") || section.titled) &&
						(!key.endsWith(":even") || even)
				)
		)

		if (made) return true
		if (source.length !== edited.length) return false

		// (Even pages' own switched on or off alone: writeEvenAndOdd.)
		const told = even && doc.evenAndOdd === undefined
		const other = source.some((section, k) => {
			const now = edited[k]

			return (
				now !== undefined &&
				!section.continuous &&
				shownKey(this.sourceStories(section.references), section.titled, told) !== shownKey(shown[k] ?? new Map(), now.titled, told)
			)
		})

		if (!other) return false

		const parted = this.breakMoves(before, after)

		return !source.some((_section, k) => parted(k, k))
	}

	// Whether even pages show headers and footers of their own, in the source or as edited.
	private evenAndOdd(edited: boolean): boolean {
		const settings = this.plan.translatedXml("word/settings.xml")

		return (edited ? this.doc.evenAndOdd : undefined) ?? (settings !== undefined && settingsOf(settings).evenAndOdd)
	}

	// The headers and footers a section of the edit shows by "header:default", "footer:first"...; `references` their r:id.
	private shownStories(
		references: ReadonlyMap<string, string>,
		relationships = this.doc.eRels,
		storyOf = (part: string): RegionStory | undefined => this.regionStory(part)
	): ReadonlyMap<string, RegionStory> {
		const out = new Map<string, RegionStory>()

		for (const [key, id] of references) {
			const target = relationships.get(id)?.target ?? ""
			const story = storyOf(target.startsWith("/") ? target.slice(1) : `word/${target}`)

			if (story !== undefined) out.set(key, story)
		}

		return out
	}

	// Those a section of the source shows.
	private sourceStories(references: ReadonlyMap<string, string>): ReadonlyMap<string, RegionStory> {
		return this.shownStories(references, this.doc.tRels, part => {
			const region = this.originsOfHeaders().find(item => item.origin.part === part)?.region

			return region === undefined ? undefined : { region }
		})
	}

	private readonly regionStories = new Map<string, RegionStory | undefined>()
	private headerOrigins: readonly HeaderOrigin[] | undefined

	// The source's headers and footers, by the parts they are translated to.
	private originsOfHeaders(): readonly HeaderOrigin[] {
		return (this.headerOrigins ??= this.plan.translation.origins.flatMap(origin => {
			const tDoc = origin.stream === "styles.xml" ? this.plan.translatedXml(origin.part) : undefined
			const region = tDoc === undefined ? -1 : elementAt(this.plan.stylesDocument, origin.start)

			return tDoc === undefined || region < 0
				? []
				: [{ origin, region, tDoc, tBlocks: elementsOf(tDoc, tDoc.documentElement()), forms: undefined }]
		}))
	}

	// What header or footer part `part` is written as; undefined for the empty one that stands for none.
	private regionStory(part: string): RegionStory | undefined {
		if (this.regionStories.has(part)) return this.regionStories.get(part)

		const origin = this.originsOfHeaders().find(item => item.origin.part === part)
		const document = origin === undefined ? this.plan.editedXml(part) : undefined
		let story: RegionStory | undefined

		if (origin !== undefined) story = this.keepsAround(origin) ? { region: origin.region } : { part }
		else if (document === undefined) throw new OdtWriteRefusal("header", "a section's header or footer the edit does not hold")
		else if (!isEmptyRegion(document)) story = this.copiedRegion(part, document) ?? { part }

		this.regionStories.set(part, story)

		return story
	}

	// Whether `story` is as none at all.
	private showsNothing(story: RegionStory): boolean {
		if (story === "blank") return true

		const part = story.part ?? this.originsOfHeaders().find(item => item.region === story.region)?.origin.part
		const document = part === undefined ? undefined : this.plan.editedXml(part)

		return document !== undefined && blankStory(document)
	}

	// Whether the edit left the paragraphs the translation adds around a header or footer (the space beside it, one after a
	// table it ends in). Else what it has there is text of its own: the whole is written anew.
	private keepsAround({ origin, tDoc, tBlocks }: HeaderOrigin): boolean {
		const edited = this.plan.edits.parts.has(origin.part) ? this.plan.editedXml(origin.part) : undefined

		if (edited === undefined) return true

		const blocks = elementsOf(edited, edited.documentElement())
		const around = tBlocks.length - origin.count
		const { first } = origin

		return (
			blocks.length >= around &&
			Array.from({ length: around }, (_, k) => (k < first ? k : k - around)).every(
				k => canonicalElement(tDoc, tBlocks.at(k) ?? -1) === canonicalElement(edited, blocks.at(k) ?? -1)
			)
		)
	}

	// The source's header or footer a part made in the edit is a copy of, as the source has it or as the edit does: copied as
	// it is.
	private copiedRegion(part: string, document: XmlDocument): RegionStory | undefined {
		const key = blockForms(document, elementsOf(document, document.documentElement()), this.doc.relsOf(document)).join("\u0002")

		for (const origin of this.originsOfHeaders()) {
			const own = origin.origin.part

			if (own.startsWith("word/header") !== part.startsWith("word/header")) continue
			if (this.formsOf(origin).join("\u0002") === key) return { region: origin.region, raw: true, part }

			const edited = this.plan.edits.parts.has(own) ? this.plan.editedXml(own) : undefined

			if (
				edited !== undefined &&
				this.keepsAround(origin) &&
				blockForms(edited, elementsOf(edited, edited.documentElement()), this.doc.relsOf(edited)).join("\u0002") === key
			)
				return { region: origin.region, part }
		}

		return undefined
	}

	private formsOf(origin: HeaderOrigin): readonly string[] {
		return (origin.forms ??= blockForms(origin.tDoc, origin.tBlocks, this.doc.tRels))
	}

	// How each section of the edit is written, by its place (undefined: on the page before it): on the page style of the
	// source's section it is most like (`like`), written anew in place where no section left as it was goes by it, for the
	// first of the sections it was (`parts`: the source's sections an edited one has blocks of).
	private sectionPages(
		source: readonly SectionSetup[],
		edited: readonly { readonly section: SectionSetup; readonly like: number; readonly parts: ReadonlySet<number> }[]
	): (SectionPages | undefined)[] {
		const { plan } = this
		const layouts = plan.translation.sections
		const even = this.evenAndOdd(true)
		const keyOf = (section: SectionSetup, titled: boolean): string =>
			shownKey(this.sourceStories(section.references), titled, this.evenAndOdd(false))
		const was = source.map(section => keyOf(section, section.titled))
		// (LibreOffice may show the regular ones for them on a page after a text:section of columns.)
		const firstElements =
			!layouts.some(({ columned }) => columned) &&
			(odfVersion(plan.rootOpen) >= 1.3 ||
				[...plan.sheet.masterPages.values()].some(master => master.regions.some(region => region.kind.endsWith("-first"))))
		const planned = edited.map(({ section, like }) => {
			const base = source[like]
			const page = layouts[like]

			if (base === undefined || page === undefined) return undefined

			const shown = this.shownStories(section.references)
			const key = shownKey(shown, section.titled, even)
			const setup = PAGE_SETUP.map(local => section.properties.get(local) ?? "")
			const start = page.start ?? page.master
			const chained = start !== page.master
			const mainSide = masterStartType(plan.sheet, page.master)
			const { regions, first: opening } = pageRegions(
				shown,
				section.titled,
				even,
				chained,
				// (The first page of one for a side of the paper is, to LibreOffice, the blank one it puts before.)
				firstElements && mainSide === "nextPage",
				story => this.showsNothing(story)
			)
			const side = masterStartType(plan.sheet, start)
			// A section starts on one side of the paper as its first page style does alone, which it keeps with the others' regions
			// where it has none of its own any more.
			const ownSide = chained && !section.titled && section.start === side && side !== mainSide
			const first = ownSide ? regions : opening
			const setupKept = PAGE_SETUP.every((local, k) => (base.properties.get(local) ?? "") === setup[k])

			return {
				key: [page.master, first === undefined ? "" : start, key, ...setup].join("\u0001"),
				// (A document without page styles has none to leave as it was.)
				changed: key !== was[like] || plan.sheet.masterPages.size === 0 || !setupKept,
				pagesKept: chained && first !== undefined && setupKept && shownKey(shown, false, even) === keyOf(base, false),
				regions,
				first,
				names: first === undefined && section.titled === base.titled && !chained ? [page.master] : [page.master, start]
			}
		})
		// Even pages have headers and footers of their own where a page style says some (Pages.evenAndOdd): with none left that
		// does, one says its regular ones.
		const sided = (own: (typeof planned)[number]): boolean =>
			own !== undefined &&
			(own.changed
				? [...own.regions.keys()]
				: own.names.flatMap(name =>
						(plan.sheet.masterPages.get(name)?.regions ?? []).filter(region => region.display).map(({ kind }) => kind)
					)
			).some(element => element.endsWith("-left"))
		const siding = even && !planned.some(sided) ? planned.find(own => own !== undefined && own.regions.size > 0)?.key : undefined
		const pages = planned.map(own =>
			own === undefined || own.key !== siding ? own : { ...own, changed: true, pagesKept: false, regions: withEven(own.regions) }
		)
		// The page styles a section left as it was goes by, and the sections (SectionPages.key) others are written in place for.
		const left = new Set(
			pages.flatMap(own => (own === undefined ? [] : !own.changed ? own.names : own.pagesKept ? own.names.slice(0, 1) : []))
		)
		const owners = new Map<string, string>()

		pages.forEach((own, e) => {
			const { like = -1, parts = new Set<number>() } = edited[e] ?? {}
			const sections = parts.size === 0 ? [like] : [...parts]

			for (const name of own?.names ?? []) {
				const was = sections.some(k => layouts[k]?.master === name || layouts[k]?.start === name)

				if (own?.changed === true && was && !left.has(name) && !owners.has(name)) owners.set(name, own.key)
			}
		})

		return pages.map(own => own && { ...own, inPlace: new Set(own.names.filter(name => owners.get(name) === own.key)) })
	}

	// The page style a section starts at: the source's (`page`) where it shows what that does, else that one written with the
	// section's headers and footers. `inForce`: the one the section before is on, which named again only breaks the page where
	// no page number is `numbered` anew.
	private regionalStart(
		own: SectionPages,
		page: SectionLayout,
		base: SectionSetup,
		section: SectionSetup,
		numbered: boolean,
		inForce: string | undefined
	): string {
		const starting = page.start ?? page.master
		const chained = starting !== page.master

		if (!own.changed) {
			const name = section.titled ? starting : page.master

			return name !== inForce || numbered
				? name
				: this.startingAt({ master: page.master, start: section.titled && chained ? starting : undefined }, [])
		}

		const known = this.startsOf.get(own.key)

		if (known !== undefined && (known !== inForce || numbered)) return known

		// A text:section that opens its page has columns of its own.
		if (
			page.columned &&
			base.properties.get("cols") !== section.properties.get("cols") &&
			!this.recolumned.has(base.node) &&
			this.recolumned.add(base.node).size > 0
		)
			this.sectionColumns(base.node, section.node, section.node, true)

		const inPlace = (name: string): boolean => known === undefined && own.inPlace.has(name)
		const at = { base, section, columned: page.columned }
		const { sheet } = this.plan
		// Without a first page of its own the section stays on the page style, whatever that would lead to.
		const next = own.first === undefined && followerOf(sheet, sheet.masterPages.get(page.master)) !== undefined ? "" : undefined
		// A first page made for it takes the page style's place, which the section's first block names already.
		const opening = own.first !== undefined && !chained
		const pages = own.pagesKept ? page.master : this.addPageStyle(page.master, own.regions, inPlace(page.master) && !opening, next, at)
		const start =
			own.first === undefined
				? pages
				: this.addPageStyle(starting, own.first, inPlace(starting), pages, { ...at, pages: own.regions })

		if (PAGE_SETUP.some(local => base.properties.get(local) !== section.properties.get(local))) this.pageChanged = true

		this.startsOf.set(own.key, start)

		return start
	}

	// Page style `name` of the source written with headers and footers `regions` as `section` sets its pages up (`base`: the
	// source's section it was): in place (`alone`), or as a copy. Its name.
	private addPageStyle(
		name: string,
		regions: PageRegions,
		alone: boolean,
		next: string | undefined,
		{
			base,
			section,
			columned,
			pages
		}: {
			readonly base: SectionSetup
			readonly section: SectionSetup
			readonly columned: boolean
			// Those of the pages after the first page this is.
			readonly pages?: PageRegions
		}
	): string {
		const { sheet } = this.plan
		const { tBody, eBody } = this.doc
		const master = sheet.masterPages.get(name)
		const layout = master?.pageLayout === undefined ? undefined : sheet.pageLayouts.get(master.pageLayout)
		const margins = childNamed(eBody, section.node, "pgMar")
		const stated = new Map<RegionKind, StatedRegion>()
		const resized = ["pgSz", "pgMar"].some(local => base.properties.get(local) !== section.properties.get(local))
		let changed = PAGE_SETUP.some(
			local => base.properties.get(local) !== section.properties.get(local) && !(columned && local === "cols")
		)

		for (const kind of REGION_KINDS) {
			const stories = [...regions].filter(([element]) => element.startsWith(kind)).map(([, story]) => story)
			const shown = master?.regions.some(region => region.kind === kind && region.display) === true

			if (stories.length === 0) {
				stated.set(kind, { shown: false, gap: 0, kept: !shown })
				changed ||= shown

				continue
			}

			const twips = (local: string): number => Number(eBody.attribute(margins, `w:${local}`) ?? "0")
			const edge = kind === "header" ? "top" : "bottom"
			const extent = twips(edge) - twips(kind)
			// Where it alone shows one, the first page's layout says where that is (Pages.sectPr).
			const placed =
				pages === undefined ||
				pages.has(kind) ||
				twipsOf(parseLength(layout?.properties.attributes.get(`fo:margin-${edge}`)) ?? 0) === twips(kind)
			const current = regionSpacing(layout, kind)
			const gaps = new Set(stories.flatMap(story => (story === "blank" ? [] : [this.storyGap(kind, story)])))
			const alike = gaps.size === 0 ? (shown ? current : 0) : gaps.size === 1 ? (gaps.values().next().value ?? 0) : 0
			const gap = alike <= extent ? alike : 0
			const kept = shown && gap === current && placed

			stated.set(kind, { shown: true, gap, kept })
			changed ||= !kept
		}

		const gaps = new Map([...stated].filter(([, region]) => region.shown).map(([kind, { gap }]) => [kind, gap]))
		const made = alone || (master === undefined && sheet.masterPages.size > 0 && !this.pageStyles.some(page => page.name === name))
		let ownLayout: string | undefined

		if (layout === undefined || layout.name === "") {
			if (changed || master === undefined) ownLayout = this.newLayout(section.node, gaps, columned)
		} else if (changed) {
			const patch = this.layoutPatch(tBody, base.node, eBody, section.node, layout.name, new Map(), true, columned, stated)
			// (A copy of the page style made before may be on it.)
			const shared =
				this.pageStyles.some(({ source }) => source === master?.node) ||
				[...sheet.masterPages.values()].some(other => other !== master && other.pageLayout === layout.name)

			if (alone && !shared) {
				this.styles.replacements.push(patch)
				this.layoutsInPlace.add(layout.name)
			} else ownLayout = this.layoutCopy(layout.name, patch)
		} else if (this.layoutsInPlace.has(layout.name)) {
			// (As the source has it, for this one.)
			ownLayout = this.layoutCopy(layout.name)
		}

		const written = made ? name : this.content.registry.name(`${name}_`)

		this.pageStyles.push({
			source: master?.node ?? -1,
			name: written,
			copy: !made || master === undefined,
			regions,
			gaps,
			layout: ownLayout,
			next,
			// (A first page may have a width of its own.)
			textWidth: pages !== undefined && layout !== undefined && !resized ? layoutTextWidth(layout) : textWidthOf(eBody, section.node)
		})

		return written
	}

	// The space beside a header or footer, a paragraph of its own in the edit (0: none): its page layout's, or the one a copy
	// of it holds.
	private storyGap(kind: RegionKind, story: Exclude<RegionStory, "blank">): number {
		if (story.region === undefined) return this.partText(story.part).gap

		const styles = this.plan.stylesDocument
		const layout = attributeOf(styles, new Namespaces(styles), styles.parent(story.region), "style:page-layout-name")

		return regionSpacing(layout === undefined ? undefined : this.plan.sheet.pageLayouts.get(layout), kind)
	}

	private readonly partTexts = new Map<string, PartText>()

	// A header or footer made in the edit, written; its pictures, fields and paragraphs from the source's it is a copy of.
	private partText(part: string): PartText {
		let written = this.partTexts.get(part)

		if (written !== undefined) return written

		const document = this.plan.editedXml(part)

		if (document === undefined) throw new OdtWriteRefusal("header", "a section's header or footer the edit does not hold")

		const { stylesDocument: styles } = this.plan
		const namespaces = new Namespaces(styles)
		const header = part.startsWith("word/header")
		const blocks = elementsOf(document, document.documentElement())
		const gap = blocks.length > 1 ? spacerGap(document, (header ? blocks.at(-1) : blocks[0]) ?? -1) : 0
		const own = gap === 0 ? blocks : header ? blocks.slice(0, -1) : blocks.slice(1)
		const origins = this.originsOfHeaders()
		// The source's it is, or began as a copy of: what the edit could not write of that one it cannot of this.
		const original = origins.find(({ origin }) => origin.part === (this.plan.edits.copies?.get(part) ?? part))

		if (original !== undefined) {
			const { origin, region, tDoc, tBlocks } = original
			const forms = new Set(blockForms(document, own, this.doc.relsOf(document)))
			const same = this.formsOf(original).some((form, k) => tDoc.textContent(tBlocks[k] ?? -1) !== "" && forms.has(form))

			if (same || keepsCopied(tDoc.textContent(tDoc.documentElement()), document.textContent(document.documentElement()))) {
				if (origin.lossy.some(reason => LOCKING_REASONS.has(reason)))
					throw new OdtWriteRefusal("locked", `a header or footer the editor shows approximated (${origin.lossy.join(", ")})`)

				this.refuseUntranslated(styles, namespaces, region, "styles")
			}
		}

		const changes: string[] = []
		const emitter = new OdfEmitter(
			this.storyContext(
				changes,
				origins.map(({ origin, region, tDoc, tBlocks }) => ({
					tree: this.regionTree(styles, namespaces, region),
					tDoc,
					tBlocks: tBlocks.slice(origin.first, origin.first + origin.count)
				}))
			)
		)
		const markup = emitter.blocks(document, own)

		written = {
			gap,
			records:
				changes.length === 0 ? "" : `<text:tracked-changes${this.styles.declarations}>${changes.join("")}</text:tracked-changes>`,
			text: markup
		}
		this.written += own.length
		this.partTexts.set(part, written)

		return written
	}

	// Header or footer `story` as region `element` of page style `page`. `placed` holds the ones the write has placed: each
	// another time is a copy, of new ids.
	private regionMarkup(page: PageStyle, element: string, story: RegionStory, placed: Set<string>): string {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const header = element.startsWith("header")
		const { declarations } = this.styles

		if (story === "blank") return `<style:${element}${declarations}><text:p/></style:${element}>`

		let open = `<style:${element}${declarations}>`
		let close = `</style:${element}>`
		let written: Pick<PartText, "records" | "text">
		let copy: boolean

		if (story.region === undefined) {
			written = this.partText(story.part)
			copy = placed.has(story.part)
			placed.add(story.part)
		} else {
			const node = story.region
			const own = masterRegionKind(elementName(styles, namespaces, node)) === element

			copy = page.copy || !own || styles.parent(node) !== page.source
			written = (story.raw === true ? undefined : this.regionTexts.get(node)) ?? this.regionSource(node, page.textWidth)

			if (own) {
				open = decodeUtf8(styles.bytes.subarray(styles.start(node), styles.openEnd(node))).replace(/\s*\/?>$/u, ">")
				close = `</${styles.name(node)}>`
			}
		}

		const gap = this.storyGap(header ? "header" : "footer", story)
		const spacer = gap > 0 && gap !== page.gaps.get(header ? "header" : "footer") ? this.spacer(gap) : ""
		const content = header ? written.text + spacer : spacer + written.text
		// (LibreOffice takes a region without a paragraph for none.)
		const markup = `${open}${written.records}${content.trim() === "" ? "<text:p/>" : content}${close}`

		return copy ? this.copiedMarkup(markup) : markup
	}

	// A header's or footer's content as the source has it, on pages `width` twips of text wide: a table that follows another
	// width keeps the one it shows.
	private regionSource(node: number, width: number): Pick<PartText, "records" | "text"> {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)

		if (styles.isSelfClosing(node)) return { records: "", text: "" }

		const first = styles.firstChildElement(node)
		const recorded = first >= 0 && elementName(styles, namespaces, first) === "text:tracked-changes"
		const layout = attributeOf(styles, namespaces, styles.parent(node), "style:page-layout-name")
		let fixes: readonly Replacement[] = []

		if (Math.abs(layoutTextWidth(layout === undefined ? undefined : this.plan.sheet.pageLayouts.get(layout)) - width) > 1) {
			const changed = this.pageChanged

			this.pageChanged = true
			fixes = inOrder(this.regionTableFixes(styles.start(node), styles.end(node)))
			this.pageChanged = changed
		}

		let at = recorded ? styles.end(first) : styles.contentStart(node)
		let text = ""

		for (const fix of fixes) {
			text += decodeUtf8(styles.bytes.subarray(at, fix.start)) + fix.text
			at = fix.end
		}

		return {
			records: recorded ? decodeUtf8(styles.raw(first)) : "",
			text: text + decodeUtf8(styles.bytes.subarray(at, styles.contentEnd(node)))
		}
	}

	// The page styles of `pageStyles` put into styles.xml.
	private placePageStyles(): void {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const placed = new Set<string>()
		const written = this.pageStyles.map(page => {
			// One the source hides stays so.
			const hidden = new Map(
				[...this.plan.sheet.masterPages.values()]
					.find(({ node }) => node === page.source)
					?.regions.flatMap(region =>
						region.display ? [] : [[region.kind as string, decodeUtf8(styles.raw(region.node))] as const]
					)
			)
			const regions = REGIONS.map(element => {
				const story = page.regions.get(element)
				const kept = hidden.get(element) ?? ""

				return story !== undefined ? this.regionMarkup(page, element, story, placed) : page.copy ? this.copiedMarkup(kept) : kept
			}).join("")

			if (page.source < 0)
				return `<style:master-page${this.styles.declarations} style:name="${esc(page.name)}" style:page-layout-name="${esc(page.layout ?? "")}"${page.next === undefined ? "" : ` style:next-style-name="${esc(page.next)}"`}>${regions}</style:master-page>`

			const node = page.source
			const changes = new Map<string, string | undefined>([
				...(page.copy
					? ([
							["style:name", page.name],
							["style:display-name", undefined]
						] as const)
					: []),
				...(page.layout === undefined ? [] : ([["style:page-layout-name", page.layout]] as const)),
				...(page.next === undefined ? [] : ([["style:next-style-name", page.next === "" ? undefined : page.next]] as const))
			])
			const open = decodeUtf8(styles.bytes.subarray(styles.start(node), styles.openEnd(node))).replace(/\s*\/?>$/u, ">")
			let rest = ""
			let at = styles.isSelfClosing(node) ? styles.end(node) : styles.contentStart(node)

			// What the page style has besides.
			for (const child of elementsOf(styles, node)) {
				if (masterRegionKind(elementName(styles, namespaces, child)) === undefined) continue

				rest += decodeUtf8(styles.bytes.subarray(at, styles.start(child)))
				at = styles.end(child)
			}

			if (!styles.isSelfClosing(node)) rest += decodeUtf8(styles.bytes.subarray(at, styles.contentEnd(node)))

			const tag = startTagOf({ document: styles, namespaces }, node, open, changes)
			const content = regions + (page.copy ? this.copiedMarkup(rest) : rest)

			return content === "" ? tag.replace(/>$/u, "/>") : `${tag}${content}</${styles.name(node)}>`
		})
		let added = ""

		this.pageStyles.forEach((page, k) => {
			const markup = written[k] ?? ""

			if (page.copy) added += markup
			else this.replaceWithin(styles.start(page.source), styles.end(page.source), markup)
		})

		if (added !== "") this.addMasters(added)
	}

	// The headers and footers an edited section shows that its source section (`before`) did not name: those of a section
	// joined to it (ECMA-376 Part 1 §17.10.5), by the master page element each is, and its element in styles.xml. One
	// without an element of its own there (an empty first page's) is what a page style without it shows.
	private regionsTaken(before: number, after: number): readonly { readonly element: string; readonly region: number }[] {
		const { tBody, eBody } = this.doc
		const references = (document: XmlDocument, sectPr: number): Map<string, string> =>
			new Map(
				elementsOf(document, sectPr)
					.filter(child => /^(?:header|footer)Reference$/u.test(document.localName(child)))
					.map(child => [
						`${document.localName(child).slice(0, 6)}:${document.attribute(child, "w:type") ?? "default"}`,
						document.attribute(child, "r:id") ?? ""
					])
			)

		return this.regionsOf(references(eBody, after), references(tBody, before), childNamed(eBody, after, "titlePg") >= 0)
	}

	// The headers and footers `shown` (their r:id by "header:default", "footer:first"...; `titled`: a first page's too)
	// that are none of `own`.
	private regionsOf(
		shown: ReadonlyMap<string, string>,
		own: ReadonlyMap<string, string>,
		titled: boolean
	): readonly { readonly element: string; readonly region: number }[] {
		const out: { element: string; region: number }[] = []

		for (const [key, id] of shown) {
			const [kind = "", type = ""] = key.split(":")

			// The first and even pages of a page style without their own show its regular ones.
			if (own.has(key) || (type === "first" && !titled) || (type !== "default" && id === shown.get(`${kind}:default`))) continue

			const part = `word/${this.doc.eRels.get(id)?.target ?? ""}`
			const origin = this.plan.translation.origins.find(item => item.stream === "styles.xml" && item.part === part)
			const region = origin === undefined ? -1 : elementAt(this.plan.stylesDocument, origin.start)

			if (region >= 0) out.push({ element: `${kind}${type === "first" ? "-first" : type === "even" ? "-left" : ""}`, region })
		}

		return out
	}

	// By an edited section's w:sectPr: what regionsTaken found.
	private readonly sectionRegions = new Map<number, ReturnType<OdtWrite["regionsTaken"]>>()

	// The master page a section starts at, copied with `regions` (and page layouts of its own): the first page's where it
	// has one, which its pages' follows (style:next-style-name, §16.9).
	private startingAt(
		section: { readonly master: string; readonly start?: string | undefined },
		regions: ReturnType<OdtWrite["regionsTaken"]>,
		layout?: string,
		firstLayout?: string
	): string {
		const pages = this.copyMaster(section.master, layout, undefined, regions)

		return section.start === undefined || section.start === section.master ? pages : this.copyMaster(section.start, firstLayout, pages)
	}

	// A header or footer of the source as a master page's `element`, with what the edit wrote in it: the space its page
	// layout puts beside it is a paragraph of its own, as the translation shows it.
	private regionCopy({ element, region }: { readonly element: string; readonly region: number }): string {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const header = element.startsWith("header")
		const start = styles.contentStart(region)
		const end = styles.contentEnd(region)
		const written = styles.isSelfClosing(region)
			? this.regionTexts.get(region)?.text
			: this.styles.replacements.find(item => item.start === start && item.end === end)?.text
		const first = styles.firstChildElement(region)
		const records =
			written !== undefined
				? (this.storyRecords.get(region) ?? "")
				: first >= 0 && elementName(styles, namespaces, first) === "text:tracked-changes"
					? decodeUtf8(styles.raw(first))
					: ""
		const content = written ?? (styles.isSelfClosing(region) ? "" : decodeUtf8(this.plan.stylesBytes.subarray(start, end)))
		const layoutName = attributeOf(styles, namespaces, styles.parent(region), "style:page-layout-name")
		const layout = layoutName === undefined ? undefined : this.plan.sheet.pageLayouts.get(layoutName)
		const gap = twipsOf(
			parseLength((header ? layout?.header : layout?.footer)?.attributes.get(header ? "fo:margin-bottom" : "fo:margin-top")) ?? 0
		)
		const spacer = gap > 0 ? this.spacer(gap) : ""
		const at = content.indexOf(records) + records.length

		return `<style:${element}${this.styles.declarations}>${header ? content + spacer : content.slice(0, at) + spacer + content.slice(at)}</style:${element}>`
	}

	// An edited block written from a translated one that no longer starts a section: it names no master page, unless it
	// starts one itself.
	private unstart(t: number, e: number): boolean {
		const doc = this.doc

		if (!doc.unstarted.has(t) || doc.masters.has(e) || doc.tBody.localName(t) !== doc.eBody.localName(e)) return false

		doc.masters.set(e, "")
		doc.forced.add(e)

		if (doc.unstarted.get(t) === true) doc.pageNumbers.set(e, "auto")

		return true
	}

	// Blocks the edit put before the first one of a section, or the removal of that one: a page style starts at the block
	// that names it (Part 3 §19.501), so the section's new first block takes the name over from the old one. `match`: the
	// edited block each translated one is.
	private startSections(match: Int32Array | number[]): void {
		const doc = this.doc
		const edited = this.editedSections ?? []
		const after = (document: XmlDocument, sectPr: number, index: (block: number) => number): number => {
			const at = index(document.parent(document.parent(sectPr)))

			return at < 0 ? -1 : at + 1
		}

		this.sourceSections.forEach((_section, k) => {
			const previous = this.sourceSections[k - 1]
			const ending = previous === undefined ? undefined : this.sectionPairs.get(previous)

			// After a removed break: sectionBreaks placed it.
			if (previous !== undefined && ending === undefined) return

			const from = previous === undefined ? 0 : after(doc.tBody, previous, block => doc.tIndex(block))
			const to = ending === undefined ? 0 : after(doc.eBody, ending, block => doc.eIndex(block))
			const source = doc.tBlocks[from]
			const start = doc.eBlocks[to]

			if (from < 0 || to < 0 || source === undefined || start === undefined || match[from] === to) return
			if (doc.eBody.localName(start) !== "p" && doc.eBody.localName(start) !== "tbl") return

			// The old first block alone edited in place: written from it, it keeps what it names.
			if (
				(match[from] ?? -1) < 0 &&
				(from === 0 ? -1 : match[from - 1]) === to - 1 &&
				(from + 1 === doc.tBlocks.length ? doc.eBlocks.length : match[from + 1]) === to + 1
			)
				return

			const section = this.plan.translation.sections[k]

			if (section === undefined || this.masterNamed(from) === "") return

			const master = section.start ?? section.master
			const number = pageStart(doc.eBody, edited[ending === undefined ? 0 : edited.indexOf(ending) + 1] ?? -1)
			// The block of the source's that now starts the section (the old first one removed): one naming its page style already
			// stays as it is.
			const moved = match.indexOf(to)

			if (
				moved >= 0 &&
				(match[from] ?? -1) < 0 &&
				number === undefined &&
				!doc.masters.has(start) &&
				this.masterNamed(moved) === master
			)
				return

			if (moved >= 0) match[moved] = -1
			if (!doc.masters.has(start)) doc.masters.set(start, master)
			if (number !== undefined && !doc.pageNumbers.has(start)) doc.pageNumbers.set(start, number)

			doc.forced.add(start)
			doc.unstarted.set(source, pageStart(doc.tBody, this.sourceSections[k] ?? -1) !== undefined)
		})
	}

	// The page style the source element of a translated block names to start at it (its style's or one that comes from);
	// "" for none.
	private masterNamed(block: number): string {
		const unit = this.unitOf(block)

		if (unit === undefined) return ""

		const tree = this.plan.tree(unit)
		const node = this.sourceElements(unit)?.[block - unit.origin.first]

		if (node === undefined) return ""

		const family = elementName(tree.document, tree.namespaces, node) === "table:table" ? "table" : "paragraph"

		return this.styleMaster(family, attributeNamed(tree, node, family === "table" ? "table:style-name" : "text:style-name"))
	}

	private styleMaster(family: "paragraph" | "table", style: string | undefined): string {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		return this.resolver.inherited(family, style, "content", "style:master-page-name") ?? ""
	}

	// The page number a block kept in its source's style `style` states beside the page style the edit starts at it: none
	// where that style says one but names no page style, which means nothing there.
	private numberOf(block: number, family: "paragraph" | "table", style: string | undefined): string | undefined {
		const { masters, pageNumbers } = this.doc
		const idle =
			(masters.get(block) ?? "") !== "" &&
			this.styleMaster(family, style) === "" &&
			(this.stylePageNumber(family, style) ?? "auto") !== "auto"

		return pageNumbers.get(block) ?? (idle ? "auto" : undefined)
	}

	private stylePageNumber(family: "paragraph" | "table", style: string | undefined): string | undefined {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		return this.resolver.resolve(family, style, "content").properties(family).attributes.get("style:page-number")
	}

	// Tables in the headers and footers of styles.xml's span [start, end) (a master page) whose width follows the page,
	// restyled to the widths their translation shows (the page under them was set up anew): start tag replacements.
	private regionTableFixes(start: number, end: number): Replacement[] {
		const plan = this.plan
		const styles = plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const out: Replacement[] = []

		for (const origin of plan.translation.origins) {
			if (origin.stream !== "styles.xml" || origin.start < start || origin.end > end) continue

			const node = elementAt(styles, origin.start)
			const translated = plan.translation.parts.get(origin.part)

			if (node < 0 || !(translated instanceof Uint8Array)) continue

			const flow = elementsOf(styles, node).filter(child => {
				const name = elementName(styles, namespaces, child)

				return name === "text:p" || name === "text:h" || name === "table:table"
			})

			if (flow.length !== origin.count) continue

			const tDoc = parseXml(translated)
			const tBlocks = elementsOf(tDoc, tDoc.documentElement())
			const tree = this.regionTree(styles, namespaces, node)

			flow.forEach((child, k) => {
				if (elementName(styles, namespaces, child) !== "table:table") return

				const story: FixedStory = { tDoc, scope: "styles", stream: this.styles }
				const t = tBlocks[origin.first + k] ?? -1
				const fixed = this.fixedTable(tree, child, t, undefined, story)

				if (fixed !== undefined) out.push(fixed)

				appendAll(out, this.nestedTables(tree, child, t, story))
			})
		}

		return out
	}

	// The edited block section `k` starts with: the first after the paragraph ending the section before.
	private sectionStart(after: readonly number[], k: number): number {
		const doc = this.doc
		// The edit's sections all (a new one's break too): the one before this one ends where it starts.
		const all = this.editedSections ?? after
		const at = all.indexOf(after[k] ?? -1)

		if (at <= 0) return doc.eBlocks[0] ?? -1

		const sectPr = all[at - 1] ?? -1
		const paragraph = sectPr < 0 ? -1 : doc.eBody.parent(doc.eBody.parent(sectPr))
		const index = doc.eBlocks.indexOf(paragraph)

		return index < 0 ? -1 : (doc.eBlocks[index + 1] ?? -1)
	}

	// A copy of page layout `name`, `patch` (a replacement inside it) applied, under a name of its own.
	private layoutCopy(name: string, patch?: Replacement): string {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const stack = [styles.documentElement()]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			for (let child = styles.firstChildElement(node); child >= 0; child = styles.nextSiblingElement(child)) {
				const element = elementName(styles, namespaces, child)

				if (element === "office:automatic-styles" || element === "office:styles") stack.push(child)
				else if (element === "style:page-layout" && attributeOf(styles, namespaces, child, "style:name") === name) {
					const bytes = this.plan.stylesBytes
					const start = styles.start(child)
					const end = styles.end(child)

					if (patch !== undefined && (patch.start < start || patch.end > end))
						throw new OdtWriteRefusal("sections", "page setup outside its page layout")

					const patched =
						patch === undefined
							? decodeUtf8(bytes.subarray(start, end))
							: `${decodeUtf8(bytes.subarray(start, patch.start))}${patch.text}${decodeUtf8(bytes.subarray(patch.end, end))}`
					const mirror = this.doc.mirror
					// A copy mirrors its margins as the edit set the document's.
					const markup =
						mirror === undefined
							? patched
							: mirroredTag(
									patched,
									mirror,
									attributeOf(styles, namespaces, child, "style:page-usage"),
									styleAttribute(namespaces, child, "page-usage")
								)

					return this.styles.registry.element(`page-layout\u0000${markup}`, `${name}_`, made =>
						markup.replace(
							/^(<[^>]*?\s[A-Za-z0-9_.-]*:?name=")[^"]*(")/u,
							(_match, open: string, close: string) => `${open}${esc(made)}${close}`
						)
					)
				}
			}
		}

		throw new OdtWriteRefusal("sections", `page setup of a page layout styles.xml does not have (${name})`)
	}

	// A copy of a master page under a new name, added to office:master-styles.
	private copyMaster(name: string, layout?: string, next?: string, regions: ReturnType<OdtWrite["regionsTaken"]> = []): string {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const stack = [styles.documentElement()]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			for (let child = styles.firstChildElement(node); child >= 0; child = styles.nextSiblingElement(child)) {
				const element = elementName(styles, namespaces, child)

				if (element === "office:master-styles") stack.push(child)
				else if (element === "style:master-page" && attributeOf(styles, namespaces, child, "style:name") === name) {
					const own = this.plan.sheet.masterPages.get(name)?.regions ?? []
					const regular = new Set([
						...regions.map(region => region.element),
						...own.flatMap(({ kind, display }) => (display ? [kind] : []))
					])

					// LibreOffice shows a first or even pages' one only beside the others'.
					if (regions.some(({ element }) => !regular.has(element.replace(/-.*$/u, ""))))
						throw new OdtWriteRefusal("sections", "a header or footer of first or even pages alone")

					const copy = this.content.registry.name(`${name}_`)

					this.newMasters.push({
						start: styles.start(child),
						end: styles.end(child),
						name: copy,
						layout,
						next,
						// On a page layout of its own, its tables that follow the page keep the widths they show.
						extra: layout === undefined ? [] : this.regionTableFixes(styles.start(child), styles.end(child)),
						regions: regions.map(region => ({
							...region,
							at: regionPlace(styles, namespaces, child, region.element)
						}))
					})
					this.copies.set(copy, name)
					this.masterAt ??= styles.contentEnd(node)

					return copy
				}
			}
		}

		throw new OdtWriteRefusal("sections", `a section of a master page styles.xml does not have (${name})`)
	}

	// The master page each copy is of.
	private readonly copies = new Map<string, string>()
	// The first block (by index) of each edited section that starts a page, in order.
	private pageSections: readonly number[] | undefined

	// By the first block of an edited section that is several of the source's: the page style each of those started, and the
	// one it goes by.
	private readonly joinedPages = new Map<number, ReadonlyMap<string, string>>()

	// Whether a section goes by another page style than the source's (masterNow).
	private get pagesRenamed(): boolean {
		return this.copies.size + this.joinedPages.size > 0
	}

	// The page style `master` an edited block's source names, as the block's section goes by now: where the edit made that
	// section start on a copy of it, or joined it to one of another, the block breaks a page within those pages and names
	// their style, or it would start a section of its own.
	private masterNow(block: number, master: string): string {
		// (eachSection names each such block's own.)
		if (this.mode.eachSection) return this.doc.masters.get(block) ?? master
		if (this.goesOnPage(this.doc.eIndex(block)) || this.startsFirstPage(block, master)) return ""
		if (!this.pagesRenamed || !breaksPageBefore(this.doc.eBody, block)) return master

		const { eBlocks, masters } = this.doc
		const index = this.doc.eIndex(block)

		this.pageSections ??= [...eBlocks.keys()].filter(k => k === 0 || this.startsSectionPage(k))

		const start = this.pageSections.findLast(k => k <= index)

		if (start === undefined || start === index) return master

		const first = eBlocks[start] ?? -1
		const now = masters.get(first)

		return now !== undefined && this.copies.get(now) === master ? now : (this.joinedPages.get(first)?.get(master) ?? master)
	}

	// Whether naming page style `master` would start a new first page where an edited block shows a page break alone: anywhere
	// but after a table that is not the last of its element (Pages.pageStyle).
	private startsFirstPage(block: number, master: string): boolean {
		const { eBody, eBlocks } = this.doc
		const { sheet } = this.context
		const index = this.doc.eIndex(block)

		if (
			index <= 0 ||
			followerOf(sheet, sheet.masterPages.get(master)) === undefined ||
			!breaksPageBefore(eBody, block) ||
			this.startsSectionPage(index)
		)
			return false
		if (this.unwrapped || eBody.localName(eBlocks[index - 1] ?? -1) !== "tbl") return true

		const t = this.matched?.indexOf(index - 1) ?? -1
		const unit = this.unitOf(t)

		return unit !== undefined && t === unit.origin.first + unit.origin.count - 1
	}

	// The edited block each translated one is, where one matched.
	private matched: Int32Array | undefined
	// Whether blocks are being written with no element around them.
	private unwrapped = false

	// Blocks kept as they were that name a page style their section no longer goes by: written to name the one it does.
	private renamePages(match: Int32Array): void {
		if (
			!this.pagesRenamed &&
			(this.editedSections?.length ?? 0) < 2 &&
			![...this.context.sheet.masterPages.values()].some(master => followerOf(this.context.sheet, master) !== undefined)
		)
			return

		const { tBody, tBlocks, eBlocks, masters, forced } = this.doc

		match.forEach((e, t) => {
			const block = eBlocks[e]

			if (block === undefined || masters.has(block)) return
			if (!breaksPageBefore(tBody, tBlocks[t] ?? -1) && !this.goesOnPage(e)) return

			const source = this.sourceStyle(t)
			const master = source === undefined ? "" : this.styleMaster(source.family, source.name)
			const now = master === "" ? master : this.masterNow(block, master)

			if (now === master || this.onlyKept(t)) return

			masters.set(block, now)
			forced.add(block)
			match[t] = -1
		})
	}

	// Whether a translated block's source may only be kept as it is: writing it would be refused.
	private onlyKept(block: number): boolean {
		const unit = this.unitOf(block)

		if (unit === undefined) return false

		const { structuralOpaque, blockOpaque } = this.plan.tree(unit)

		return (
			structuralOpaque !== undefined || blockOpaque?.[block - unit.origin.first] !== undefined || this.plan.lossy(unit) !== undefined
		)
	}

	private masterAt: number | undefined
	// Master pages copied for new sections: the source's span and the copy's name.
	private readonly newMasters: {
		start: number
		end: number
		name: string
		layout: string | undefined
		next: string | undefined
		extra: Replacement[]
		// Headers and footers of other master pages it takes, and where.
		regions: { element: string; region: number; at: number }[]
	}[] = []

	// The page layout's properties element rewritten for a section's new size, margins and columns.
	private layoutPatch(
		tDoc: XmlDocument,
		before: number,
		eDoc: XmlDocument,
		after: number,
		name: string,
		references: ReadonlyMap<string, string>,
		splitSection: boolean,
		// Whether its columns are written elsewhere (a text:section's).
		ownColumns = false,
		// The header and footer the pages show, written with them (PageStyle), in place of `references`; what the edit left
		// of the layout stays then.
		stated?: ReadonlyMap<RegionKind, StatedRegion>
	): Replacement {
		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		let layout = -1
		const stack = [styles.documentElement()]

		for (let node = stack.pop(); node !== undefined && layout < 0; node = stack.pop()) {
			for (let child = styles.firstChildElement(node); child >= 0; child = styles.nextSiblingElement(child)) {
				const element = elementName(styles, namespaces, child)

				if (element === "style:page-layout" && attributeOf(styles, namespaces, child, "style:name") === name) layout = child
				else if (element === "office:automatic-styles" || element === "office:styles") stack.push(child)
			}
		}

		const properties = layout < 0 ? -1 : childNamed(styles, layout, "page-layout-properties")

		if (properties < 0) throw new OdtWriteRefusal("sections", "page setup of a page layout styles.xml does not have")

		const read = (document: XmlDocument, sectPr: number): Map<string, Map<string, string>> => {
			const out = new Map<string, Map<string, string>>()

			for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
				const values = new Map<string, string>()

				for (const attribute of document.attributes(child)) values.set(attribute.name.replace(/^w:/u, ""), attribute.value)

				out.set(document.localName(child), values)
			}

			return out
		}
		const was = read(tDoc, before)
		const now = read(eDoc, after)

		for (const local of new Set([...was.keys(), ...now.keys()])) {
			if (
				local === "pgSz" ||
				local === "pgMar" ||
				local === "cols" ||
				local === "headerReference" ||
				local === "footerReference" ||
				NOTE_PROPERTIES.has(local)
			)
				continue
			if (local === "pgNumType" && splitSection) continue
			if (local === "titlePg" && stated !== undefined) continue
			const wasType = was.get("type")?.get("val") ?? "nextPage"
			const nowType = now.get("type")?.get("val") ?? "nextPage"

			// Starting on a new page is what a section does without w:type. The part of a split section after the
			// break starts on a copy of its page style: on the side a page style for one side only starts on
			// (style:page-usage), the source's oddPage or evenPage.
			if (
				local === "type" &&
				(wasType === "nextPage" || (splitSection && (wasType === "oddPage" || wasType === "evenPage"))) &&
				nowType === "nextPage"
			)
				continue
			if (JSON.stringify([...(was.get(local) ?? [])]) !== JSON.stringify([...(now.get(local) ?? [])])) {
				throw new OdtWriteRefusal("sections", `the section property ${local}`)
			}
		}

		const twips = (values: Map<string, string> | undefined, key: string): number => Number(values?.get(key) ?? "0")
		const attributes = new Map<string, string>()

		for (const attribute of styles.attributes(properties)) attributes.set(attribute.name, attribute.value)

		// In place where the source states it (its order kept), else added.
		const set = (canonical: string, value: string): void => {
			for (const [key, before] of attributes) {
				if (canonicalAttribute(namespaces, properties, key) === canonical) {
					const length = stated === undefined ? undefined : parseLength(before)

					// A length left as it is keeps its unit.
					if (length === undefined || twipsPoints(twipsOf(length)) !== value) attributes.set(key, value)

					return
				}
			}

			attributes.set(canonical, value)
		}
		const size = now.get("pgSz")
		const margins = now.get("pgMar")
		const oldMargins = was.get("pgMar")

		const oldSize = was.get("pgSz")
		const left = (values: Map<string, string> | undefined, before: Map<string, string> | undefined, key: string): boolean =>
			stated !== undefined && twips(values, key) === twips(before, key)

		if (!left(size, oldSize, "w") || !left(size, oldSize, "h") || size?.get("orient") !== oldSize?.get("orient")) {
			set("fo:page-width", twipsPoints(twips(size, "w")))
			set("fo:page-height", twipsPoints(twips(size, "h")))
			set("style:print-orientation", size?.get("orient") === "landscape" ? "landscape" : "portrait")
		}

		for (const side of ["left", "right"])
			if (!left(margins, oldMargins, side)) set(`fo:margin-${side}`, twipsPoints(twips(margins, side)))

		// A header's or footer's extent sits inside the ODF margin (Part 3 §17.5): the margin is where the header starts
		// (w:header), and the header style's minimum height, its spacing included, reaches to where the text starts (w:top).
		const regions = new Map<string, string>()
		const region = (kind: "header" | "footer", edge: "top" | "bottom", spacing: string): void => {
			const own = stated?.get(kind)
			const shown = own === undefined ? [...references.keys()].some(key => key.startsWith(`${kind}Reference`)) : own.shown
			const distance = twips(margins, shown ? kind : edge)
			const reach = shown ? twips(margins, edge) - distance : 0
			// Text starting before the header does starts after it.
			const extent = own === undefined ? reach : Math.max(0, reach)
			const oldExtent = shown ? twips(oldMargins, edge) - twips(oldMargins, kind) : 0

			if (own?.kept !== true || !left(margins, oldMargins, edge) || !left(margins, oldMargins, kind))
				set(`fo:margin-${edge}`, twipsPoints(distance))

			if (own?.shown === false || (extent === oldExtent && (own === undefined || own.kept))) return
			if (extent < 0) throw new OdtWriteRefusal("sections", `a ${kind} starting past the text`)

			const style = childNamed(styles, layout, `${kind}-style`)
			const node = style < 0 ? -1 : childNamed(styles, style, "header-footer-properties")
			const values = new Map<string, string>()

			if (node >= 0)
				for (const attribute of styles.attributes(node))
					values.set(canonicalAttribute(namespaces, node, attribute.name), attribute.value)

			let gap = own?.gap ?? twipsOf(parseLength(values.get(spacing)) ?? 0)

			// The translation shows the spacing as a paragraph of the header's own (the edit keeps it): where the text
			// starts closer than the spacing, the spacing becomes that paragraph in the header itself.
			if (extent < gap) {
				this.spacers.push({ layout: name, kind, gap })
				gap = 0
			}

			values.delete("svg:height")
			// The minimum height includes the spacing (LibreOffice, measured; the translation reads it so).
			values.set("fo:min-height", twipsPoints(extent))
			values.set(spacing, twipsPoints(gap))

			let inner = ""

			for (let child = node < 0 ? -1 : styles.firstChildElement(node); child >= 0; child = styles.nextSiblingElement(child))
				inner += decodeUtf8(styles.raw(child))

			regions.set(
				`style:${kind}-style`,
				`<style:${kind}-style${this.styles.declarations}><style:header-footer-properties${[...values].map(([key, value]) => ` ${key}="${esc(value)}"`).join("")}${inner === "" ? "/>" : `>${inner}</style:header-footer-properties>`}</style:${kind}-style>`
			)
		}

		region("header", "top", "fo:margin-bottom")
		region("footer", "bottom", "fo:margin-top")

		// Columns the edit left are the source's own: w:cols says of the line between them only that there is one, and a
		// page setup scales unequal widths, which style:rel-width gives as shares (Part 3 §20.340).
		const wasCols = was.get("cols")
		const cols = now.get("cols")
		const canonicalCols = (document: XmlDocument, sectPr: number): string => {
			const node = childNamed(document, sectPr, "cols")

			return node < 0 ? "" : canonicalElement(document, node)
		}
		const columnsKept =
			ownColumns ||
			canonicalCols(tDoc, before) === canonicalCols(eDoc, after) ||
			(wasCols?.get("equalWidth") === "0" &&
				cols?.get("equalWidth") === "0" &&
				wasCols.get("num") === cols.get("num") &&
				(wasCols.get("sep") === "1") === (cols.get("sep") === "1"))
		const columns = columnsKept
			? ""
			: columnsMarkup(Number(cols?.get("num") ?? "1") || 1, twips(cols, "space"), cols?.get("sep") === "1", cols?.get("equalWidth"))
		let inner = ""

		for (let child = styles.firstChildElement(properties); child >= 0; child = styles.nextSiblingElement(child)) {
			if (columnsKept || elementName(styles, namespaces, child) !== "style:columns") inner += decodeUtf8(styles.raw(child))
		}

		inner = columns + inner

		const tag = styles.name(properties)
		const markup = `<${tag}${[...attributes].map(([key, value]) => ` ${key}="${esc(value)}"`).join("")}${inner === "" ? "/>" : `>${inner}</${tag}>`}`

		if (regions.size === 0) return { start: styles.start(properties), end: styles.end(properties), text: markup }

		// The header and footer styles too: the page layout's children rewritten, in their order (properties first).
		let children = ""

		for (let child = styles.firstChildElement(layout); child >= 0; child = styles.nextSiblingElement(child)) {
			const element = elementName(styles, namespaces, child)
			const replaced = child === properties ? markup : regions.get(element)

			regions.delete(element)
			children += replaced ?? decodeUtf8(styles.raw(child))
		}

		for (const added of regions.values()) children += added

		const open = decodeUtf8(styles.raw(layout)).match(/^<[^>]*?(?=\/?>)/u)?.[0] ?? ""

		return { start: styles.start(layout), end: styles.end(layout), text: `${open}>${children}</${styles.name(layout)}>` }
	}

	// A start tag of styles.xml rewritten by `edit`: in the rewrite that already starts there, else on its own.
	private patchStartTag(node: number, edit: (text: string) => string): void {
		const styles = this.plan.stylesDocument
		const start = styles.start(node)
		const replacements = this.styles.replacements
		const index = replacements.findIndex(item => item.start === start && item.end > start)
		const existing = replacements[index]

		if (existing !== undefined) {
			replacements[index] = { ...existing, text: edit(existing.text) }

			return
		}

		const end = styles.isSelfClosing(node) ? styles.end(node) : styles.contentStart(node)

		replacements.push({ start, end, text: edit(decodeUtf8(this.plan.stylesBytes.subarray(start, end))) })
	}

	// styles.xml's bytes [start, end) written as `text`, whatever was to be written within them.
	private replaceWithin(start: number, end: number, text: string): void {
		const replacements = this.styles.replacements

		replacements.splice(0, replacements.length, ...replacements.filter(item => item.start < start || item.end > end), {
			start,
			end,
			text
		})
	}

	// Mirror margins switched (w:mirrorMargins, document-wide): every page layout's pages mirror theirs, or no longer
	// do (style:page-usage "mirrored" or "all"); a layout for left or right pages only keeps that. With no master
	// page, the pages are the default page layout's (Pages): it is switched too.
	private writeMirror(): void {
		const mirror = this.doc.mirror

		if (mirror === undefined) return

		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const root = styles.documentElement()
		const defaultPages = this.plan.sheet.masterPages.size === 0

		for (let container = styles.firstChildElement(root); container >= 0; container = styles.nextSiblingElement(container)) {
			const name = elementName(styles, namespaces, container)

			if (name !== "office:styles" && name !== "office:automatic-styles") continue

			for (let node = styles.firstChildElement(container); node >= 0; node = styles.nextSiblingElement(node)) {
				const element = elementName(styles, namespaces, node)

				if (
					element !== "style:page-layout" &&
					!(defaultPages && name === "office:styles" && element === "style:default-page-layout")
				)
					continue

				const usage = attributeOf(styles, namespaces, node, "style:page-usage")

				if (mirror ? (usage ?? "all") === "all" : usage === "mirrored") {
					const attribute = styleAttribute(namespaces, node, "page-usage")

					this.patchStartTag(node, text => mirroredTag(text, mirror, usage, attribute))
				}
			}
		}
	}

	// Note numbering the edit changed (EditedDocument.notes): each changed kind's text:notes-configuration in
	// office:styles (Part 3 §16.29.3) rewritten, or added where there is none.
	private writeNotes(): void {
		const notes = this.doc.notes

		if (notes === undefined) return

		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const root = styles.documentElement()
		// Only the kinds and fields the edit changed: every other attribute is kept as the source has it.
		const configurations = (["footnote", "endnote"] as const).flatMap(kind => {
			const numbering = notes[kind]

			return numbering === undefined
				? []
				: [
						{
							kind,
							attributes: notesConfiguration(
								kind,
								numbering,
								this.plan.sheet.notesConfiguration.get(kind)?.get("text:start-numbering-at")
							),
							found: false
						}
					]
		})

		for (let container = styles.firstChildElement(root); container >= 0; container = styles.nextSiblingElement(container)) {
			if (elementName(styles, namespaces, container) !== "office:styles") continue

			for (let node = styles.firstChildElement(container); node >= 0; node = styles.nextSiblingElement(node)) {
				if (elementName(styles, namespaces, node) !== "text:notes-configuration") continue

				const kind = attributeOf(styles, namespaces, node, "text:note-class") ?? "footnote"
				const configuration = configurations.find(item => item.kind === kind)

				if (configuration === undefined) continue

				configuration.found = true
				this.patchStartTag(node, text => {
					let out = text

					for (const [name, value] of configuration.attributes) {
						const colon = name.indexOf(":")
						const attribute = styleAttribute(namespaces, node, name.slice(colon + 1), name.slice(0, colon) as "style" | "text")

						if (value !== undefined || attribute.present === true)
							out = retag(
								out,
								attribute.name,
								attribute.present === true,
								value === undefined ? "" : `${attribute.declare} ${attribute.name}="${esc(value)}"`
							)
					}

					return out
				})
			}
		}

		for (const { kind, attributes, found } of configurations) {
			let markup = ""

			for (const [name, value] of attributes) if (value !== undefined) markup += ` ${name}="${esc(value)}"`

			// Numbering as the defaults have it needs none.
			if (found || [...attributes].every(([name, value]) => value === NOTES_DEFAULTS.get(name))) continue

			this.styles.newCommon.push(`<text:notes-configuration${this.styles.declarations} text:note-class="${kind}"${markup}/>`)
		}
	}

	// Different even and odd headers switched (w:evenAndOddHeaders): on, each master page showing a header (footer)
	// gains an empty one for left pages, as Word starts even pages' (style:header-left, with a paragraph: LibreOffice shows
	// the header for one without); off, left pages show the header again (theirs is taken out: LibreOffice shows one with
	// style:display="false" all the same). The page styles written with their headers and footers have theirs already.
	private writeEvenAndOdd(): void {
		const on = this.doc.evenAndOdd

		if (on === undefined) return

		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const root = styles.documentElement()
		const shown = (node: number | undefined): node is number =>
			node !== undefined && attributeOf(styles, namespaces, node, "style:display") !== "false"

		for (let container = styles.firstChildElement(root); container >= 0; container = styles.nextSiblingElement(container)) {
			if (elementName(styles, namespaces, container) !== "office:master-styles") continue

			for (let master = styles.firstChildElement(container); master >= 0; master = styles.nextSiblingElement(master)) {
				if (elementName(styles, namespaces, master) !== "style:master-page") continue
				if (this.pageStyles.some(page => page.source === master && !page.copy)) continue

				const name = attributeOf(styles, namespaces, master, "style:name") ?? ""

				// A first page shows its own on an even page too, where LibreOffice would show those of left pages.
				if (
					on &&
					followerOf(this.plan.sheet, this.plan.sheet.masterPages.get(name)) !== undefined &&
					!this.plan.translation.sections.some(section => section.master === name)
				)
					continue

				const regions = new Map<string, number>()

				for (let region = styles.firstChildElement(master); region >= 0; region = styles.nextSiblingElement(region))
					regions.set(elementName(styles, namespaces, region), region)

				for (const kind of ["header", "footer"] as const) {
					const main = regions.get(`style:${kind}`)
					const left = regions.get(`style:${kind}-left`)

					if (!on) {
						if (shown(left)) this.replaceWithin(styles.start(left), styles.end(left), "")

						continue
					}

					if (!shown(main) || shown(left)) continue

					if (left === undefined) {
						const at = styles.end(main)

						this.styles.replacements.push({
							start: at,
							end: at,
							text: `<style:${kind}-left${this.styles.declarations}><text:p/></style:${kind}-left>`
						})
					} else {
						const start = styles.start(left)
						const end = styles.end(left)

						if (this.styles.replacements.some(item => item.start < end && start < item.end))
							throw new OdtWriteRefusal("header", "a hidden left-page header or footer the edit rewrote")

						this.styles.replacements.push({
							start,
							end,
							text: `<${styles.name(left)}${this.styles.declarations}><text:p/></${styles.name(left)}>`
						})
					}
				}
			}
		}
	}

	// Headers and footers whose spacing became a paragraph of their own (layout name, kind, spacing in twips).
	private readonly spacers: { layout: string; kind: "header" | "footer"; gap: number }[] = []

	private spacer(gap: number): string {
		const style = this.styles.registry.style(
			"paragraph",
			"P",
			"",
			`<style:paragraph-properties fo:margin-top="0pt" fo:margin-bottom="0pt" fo:line-height="${twipsPoints(gap)}"/><style:text-properties fo:font-size="1pt"/>`
		)

		return `<text:p${this.styles.declarations} text:style-name="${esc(style)}"/>`
	}

	// The spacing paragraph, exactly that tall (as the translation shows a spacing), at the end of each header (the
	// start of each footer) of the master pages on that layout; in a region the edit rewrote, in its rewrite.
	private placeSpacers(): void {
		if (this.spacers.length === 0) return

		const styles = this.plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const root = styles.documentElement()

		// Once in each header, however many sections are on the layout.
		for (const spacer of new Map(this.spacers.map(item => [`${item.layout} ${item.kind}`, item])).values()) {
			const markup = this.spacer(spacer.gap)

			for (let container = styles.firstChildElement(root); container >= 0; container = styles.nextSiblingElement(container)) {
				if (elementName(styles, namespaces, container) !== "office:master-styles") continue

				for (let master = styles.firstChildElement(container); master >= 0; master = styles.nextSiblingElement(master)) {
					if (attributeOf(styles, namespaces, master, "style:page-layout-name") !== spacer.layout) continue

					for (let region = styles.firstChildElement(master); region >= 0; region = styles.nextSiblingElement(region)) {
						const kind = masterRegionKind(elementName(styles, namespaces, region))

						if (kind === undefined || !kind.startsWith(spacer.kind)) continue
						if (attributeOf(styles, namespaces, region, "style:display") === "false") continue

						const header = spacer.kind === "header"
						const replacements = this.styles.replacements
						const index = replacements.findIndex(
							replacement =>
								replacement.start === styles.contentStart(region) && replacement.end === styles.contentEnd(region)
						)
						const rewritten = styles.isSelfClosing(region) ? undefined : replacements[index]

						if (rewritten !== undefined) {
							// After its tracked changes, which come first in it.
							const records = this.storyRecords.get(region) ?? ""

							replacements[index] = {
								...rewritten,
								text: header ? rewritten.text + markup : `${records}${markup}${rewritten.text.slice(records.length)}`
							}
						} else if (styles.isSelfClosing(region)) {
							const tag = styles.name(region)
							const open = decodeUtf8(styles.raw(region)).replace(/\s*\/>$/u, ">")
							const written = this.regionTexts.get(region)
							const text = written === undefined ? "" : written.text
							const records = written?.records ?? ""

							this.replaceWithin(
								styles.start(region),
								styles.end(region),
								`${open}${records}${header ? text + markup : markup + text}</${tag}>`
							)
						} else {
							const first = styles.firstChildElement(region)
							const at = header
								? styles.contentEnd(region)
								: first >= 0 && elementName(styles, namespaces, first) === "text:tracked-changes"
									? styles.end(first)
									: styles.contentStart(region)

							this.styles.replacements.push({ start: at, end: at, text: markup })
						}
					}
				}
			}
		}
	}

	// Tracked changes the body records, as text:changed-region markup (a header's or footer's are its own:
	// writeStories).
	private readonly changes: string[] = []

	// Adds a change's text:changed-region to `into`: its id.
	private recordChange(
		into: string[],
		declarations: string,
		kind: string,
		author: string,
		date: string | undefined,
		deleted: string
	): string {
		const id = this.changeId()

		into.push(
			`<text:changed-region${declarations} xml:id="${esc(id)}" text:id="${esc(id)}"><text:${kind}><office:change-info><dc:creator>${escText(author)}</dc:creator><dc:date>${escText((date ?? "").replace(/Z$/u, ""))}</dc:date></office:change-info>${deleted}</text:${kind}></text:changed-region>`
		)

		return id
	}

	// A new change id, free in both streams: a reader keeps the changes of all stories by id.
	private changeId(): string {
		const taken = this.plan.quotedNumbers(this.plan.stylesBytes, "ctFilen")
		let id: string

		do id = this.content.registry.name("ctFilen", true)
		while (taken.has(id.slice("ctFilen".length)))

		return id
	}

	// The changes recorded where office:text keeps them: added to its text:tracked-changes, or in one made at its start
	// (after its forms, Part 3 §3.4 office:text), its track-changes switch set as the edit's.
	private recordChanges(): void {
		const tracking = this.doc.tracking
		const dropped = this.replacedChanges()

		if (this.changes.length === 0 && tracking === undefined && dropped.length === 0) return

		const located = trackedChangesOf(this.plan)
		const switchOf = tracking === undefined ? "" : ` text:track-changes="${tracking ? "true" : "false"}"`

		if (located.container === undefined) {
			this.content.replacements.push({
				start: located.insertAt,
				end: located.insertAt,
				text: `<text:tracked-changes${this.content.declarations}${switchOf}>${this.changes.join("")}</text:tracked-changes>`,
				segment: -1
			})

			return
		}

		const { tagStart, tagEnd, prefix, close } = located.container
		const attributes = located.container.attributes.replace(/\s[A-Za-z0-9_.-]*:?track-changes="[^"]*"/u, "")

		if (close < 0) {
			this.content.replacements.push({
				start: tagStart,
				end: tagEnd,
				text: `<${prefix}tracked-changes${attributes}${switchOf}>${this.changes.join("")}</${prefix}tracked-changes>`,
				segment: -1
			})

			return
		}

		if (tracking !== undefined)
			this.content.replacements.push({
				start: tagStart,
				end: tagEnd,
				text: `<${prefix}tracked-changes${attributes}${switchOf}>`,
				segment: -1
			})

		for (const record of dropped) this.content.replacements.push({ start: record.start, end: record.end, text: "", segment: -1 })

		if (this.changes.length > 0) this.content.replacements.push({ start: close, end: close, text: this.changes.join(""), segment: -1 })
	}

	// Whether the write leaves out records of source changes (see replacedChanges).
	private droppedChanges = false

	// The records of the source's changes no written mark names any more: a rewrite wrote their paragraphs' changes
	// anew (or the edit removed them). A change some mark still names keeps its record.
	private replacedChanges(): ChangeRecord[] {
		if (this.plan.changeRecords().size === 0) return []

		const marks = this.plan.changeMarks()

		if (marks.size === 0) return []

		const replaced = this.content.replacements
			.filter(replacement => replacement.end > replacement.start)
			.sort((a, b) => a.start - b.start)
		const inside = (at: number): boolean => {
			let low = 0
			let high = replaced.length - 1

			while (low <= high) {
				const middle = (low + high) >> 1
				const item = replaced[middle]

				if (item === undefined) break
				if (at < item.start) high = middle - 1
				else if (at >= item.end) low = middle + 1
				else return true
			}

			return false
		}
		const named = new Set<string>()

		// (A text box in a deletion's new record may hold some.)
		for (const text of [...this.content.replacements.map(replacement => replacement.text), ...this.changes])
			for (const match of text.matchAll(/change-id="([^"]*)"/gu)) named.add(match[1] ?? "")

		const records = this.plan.changeRecords()
		const out: ChangeRecord[] = []

		for (const [id, at] of marks) {
			if (named.has(id) || at.some(offset => !inside(offset))) continue

			const record = records.get(id)

			if (record !== undefined) out.push(record)
		}

		this.droppedChanges = out.length > 0

		return out
	}

	// Pictures the written file adds (entry name -> bytes), and the edit's picture parts they hold.
	readonly pictures = new Map<string, Uint8Array>()
	readonly pictureParts = new Map<string, string>()

	private picture(
		document: XmlDocument,
		drawing: number,
		stream: Stream,
		pool: AtomPool,
		text: (blocks: readonly number[]) => string
	): string {
		return odfDrawing(document, drawing, {
			declarations: stream.declarations,
			graphicStyle: (properties, parent) =>
				stream.registry.style(
					"graphic",
					"fr",
					parent === undefined ? "" : ` style:parent-style-name="${esc(parent)}"`,
					`<style:graphic-properties${properties}/>`
				),
			name: prefix => stream.registry.name(prefix, true),
			picture: id => this.pictureEntry(this.doc.relsOf(document).get(id)),
			text,
			marker: type => this.marker(type),
			page: document === this.doc.eBody ? this.pageAnchors.get(drawing)?.page : undefined,
			source: this.drawingSource(document, drawing, stream, pool)
		})
	}

	// The source's drawings paired with their translations so far, by wp:docPr id: the translation numbers each, and an
	// edit keeps the number.
	private readonly sourceDrawings = new WeakMap<AtomPool, Map<string, SourceDrawing>>()
	// Where the translated body has each drawing, by id: itself, or the reference to the note it is in.
	private bodyDrawings: ReadonlyMap<string, number> | undefined
	private readonly translatedNotes = new Map<string, ReturnType<typeof byId>>()
	private readonly graphicStyles = new Map<Stream, ReadonlyMap<string, SourceElement>>()
	// Units whose atoms are known.
	private readonly learned = new Set<number>()
	// Translated pictures and boxes, by id, that may be embedded objects none of whose frames is known for theirs.
	private readonly unpaired = new Set<string>()

	// The source frame a changed drawing is written into, each once; undefined for a new drawing (a copy has an id of
	// its own).
	private drawingSource(document: XmlDocument, drawing: number, stream: Stream, pool: AtomPool): DrawingSource | undefined {
		const id = drawingId(document, drawing)

		if (id === undefined) return undefined

		// Taken out of a block not reached yet.
		if (stream === this.content && this.sourceDrawings.get(pool)?.has(id) !== true) this.learnDrawing(id)

		const drawings = this.sourceDrawings.get(pool)
		const own = drawings?.get(id)

		if (drawings === undefined || own === undefined) {
			if (this.unpaired.has(id)) throw new OdtWriteRefusal("drawing", "a drawing that may be an embedded object of the source")

			return undefined
		}

		const { tRels } = this.doc
		const keyOf = (source: SourceDrawing): string => drawingKey(source.document, source.drawing, tRels, this.plan.translation)
		// Its frame may have gone to another drawing that shows the same: then that one's.
		const source = own.atom.used ? [...drawings.values()].find(other => !other.atom.used && keyOf(other) === keyOf(own)) : own

		if (source === undefined) return undefined

		source.atom.used = true

		return {
			element: source.element,
			link: source.link,
			document: source.document,
			drawing: source.drawing,
			pageChanged: this.pageChanged,
			picture: relationship => this.pictureEntry(tRels.get(relationship)),
			style: name => this.graphicStyle(stream, name),
			graphic: () => {
				this.resolver ??= new OdfStyleResolver(this.context.sheet)

				return this.resolver
					.resolve("graphic", sourceAttribute(source.element, "draw:style-name"), stream === this.content ? "content" : "styles")
					.properties("graphic").attributes
			},
			styleElement: (name, make) => stream.registry.element(`graphic\u0000${name}`, "fr", make)
		}
	}

	// The source's groups, by the wp:docPr id of the first drawing each translated to.
	private readonly sourceGroups = new WeakMap<AtomPool, Map<string, SourceGroup>>()

	// EmitContext.group: a group stays one while its drawings stand as they were, side by side and in their order, with no
	// other drawing between them in the stacking order. Its members take the place their group has there.
	private group(
		document: XmlDocument,
		drawing: number,
		rtl: boolean,
		inText: boolean,
		stream: Stream,
		pool: AtomPool
	): { readonly markup: string; readonly drawings: readonly number[] } | undefined {
		const id = drawingId(document, drawing)

		if (id === undefined) return undefined
		if (stream === this.content && this.sourceDrawings.get(pool)?.has(id) !== true) this.learnDrawing(id)

		const group = this.sourceGroups.get(pool)?.get(id)

		if (group === undefined || group.used) return undefined

		const rels = this.doc.relsOf(document)
		const drawings: number[] = []

		for (const source of group.drawings) {
			const at = drawings.length === 0 ? drawing : drawingAfter(document, drawings.at(-1) ?? -1)

			if (
				at < 0 ||
				drawingId(document, at) !== drawingId(group.document, source) ||
				unstacked(drawingKey(document, at, rels, this.plan.translation)) !==
					unstacked(drawingKey(group.document, source, this.doc.tRels, this.plan.translation))
			)
				return undefined

			drawings.push(at)
		}

		const order = stackingOrder(document, drawings)

		if (order === undefined) return undefined

		const { element, link } = group.own
		const outer = link ?? element
		const zIndex = order === stackingOrder(group.document, group.drawings) ? undefined : String(Math.max(0, order - Z_ORDER_OFFSET))
		const text = drawings.some(at => descendant(document, at, "txbxContent") >= 0)
		const mode = text ? this.facingMode(outer, rtl, stream) : undefined
		const changes = new Map(mode === undefined ? [] : [["style:writing-mode", mode] as const])
		// Between paragraphs its drawings are placed from the page by default, in one from the paragraph, where an aligned group
		// is one drawing (frames.ts): its members stay at their positions.
		const placed = new Map<string, string>()

		if (inText && !inParagraph(outer)) {
			const resolver = (this.resolver ??= new OdfStyleResolver(this.context.sheet))
			const styleName = sourceAttribute(element, "draw:style-name")
			const given = resolver.resolve("graphic", styleName, stream === this.content ? "content" : "styles").properties("graphic")

			placed.set("style:horizontal-rel", "page").set("style:vertical-rel", "page")

			if (isAligned(given.attributes)) placed.set("style:horizontal-pos", "from-left").set("style:vertical-pos", "from-top")
		}

		const markup =
			changes.size + placed.size === 0 && zIndex === undefined
				? decodeUtf8(outer.document.raw(outer.node))
				: this.restyledDrawings(outer, changes, stream, { zIndex, placed })

		group.used = true

		for (const at of drawings) {
			const own = this.sourceDrawings.get(pool)?.get(drawingId(document, at) ?? "")

			if (own !== undefined) own.atom.used = true
		}

		return { markup: group.markup(markup), drawings }
	}

	private graphicStyle(stream: Stream, name: string): SourceElement | undefined {
		let styles = this.graphicStyles.get(stream)

		if (styles === undefined) {
			styles = automaticStyles(stream === this.styles ? this.plan.stylesDocument : this.plan.prologueDocument, "graphic")
			this.graphicStyles.set(stream, styles)
		}

		return styles.get(name)
	}

	private learnDrawing(id: string): void {
		const { tBody } = this.doc

		this.bodyDrawings ??= this.placedDrawings()

		let at = this.bodyDrawings.get(id) ?? -1

		while (at >= 0 && this.doc.tIndex(at) < 0) at = tBody.parent(at)

		const index = at < 0 ? -1 : this.doc.tIndex(at)
		const unit = this.unitOf(index)

		if (unit !== undefined) this.atomsOf([unit])
	}

	// The body's kept fields, by key.
	private bodyFields: Map<string, number[]> | undefined

	// EmitContext.strayField: that of a unit not written, or once more one that is. A sequence field's own name
	// (text:ref-name) stays with the first.
	private strayField(key: string): string | undefined {
		const { tBody } = this.doc
		const { atoms } = this.context

		if (this.bodyFields === undefined) {
			this.bodyFields = new Map()

			for (const field of elementsNamed(tBody, "fldSimple"))
				if (fieldAtom(tBody, field)) {
					const key = fieldKey(tBody, field)

					this.bodyFields.set(key, [...(this.bodyFields.get(key) ?? []), field])
				}
		}

		let stays = false

		for (const field of this.bodyFields.get(key) ?? []) {
			let at = field

			while (at >= 0 && this.doc.tIndex(at) < 0) at = tBody.parent(at)

			const unit = at < 0 ? undefined : this.unitOf(this.doc.tIndex(at))

			if (unit === undefined) continue

			stays ||= this.segmentOf.get(unit)?.kind === "kept"
			this.atomsOf([unit])
		}

		return (
			(stays ? undefined : atoms.take(key)?.bytes) ??
			atoms.bytesOf(key)?.replace(/^(<(?:[A-Za-z0-9_.-]+:)?sequence\b[^>]*?)\s[A-Za-z0-9_.-]+:ref-name="[^"]*"/u, "$1")
		)
	}

	private placedDrawings(): Map<string, number> {
		const { tBody } = this.doc
		const placed = new Map<string, number>()
		const references = new Map<string, number>()

		for (const drawing of elementsNamed(tBody, "drawing")) placed.set(drawingId(tBody, drawing) ?? "", drawing)

		for (const kind of ["footnote", "endnote"] as const) {
			const notes = this.plan.translatedXml(`word/${kind}s.xml`)
			const drawings = notes === undefined ? [] : elementsNamed(notes, "drawing")

			if (notes === undefined || drawings.length === 0) continue

			for (const node of elementsNamed(tBody, `${kind}Reference`))
				references.set(`${kind}:${tBody.attribute(node, "w:id") ?? ""}`, node)

			for (const drawing of drawings) {
				let note = drawing

				while (note >= 0 && notes.localName(note) !== kind) note = notes.parent(note)

				placed.set(drawingId(notes, drawing) ?? "", references.get(`${kind}:${notes.attribute(note, "w:id") ?? ""}`) ?? -1)
			}
		}

		return placed
	}

	// The drawings of a unit's notes with their source: atoms too where the edit changed the note. The proof writes none
	// of a note's own.
	private learnNotes(keys: readonly string[], sources: readonly SourceElement[]): void {
		const elements = this.mode.prove ? [] : sources.map(note => drawingElements(note))

		if (elements.every(found => found.length === 0)) return

		keys.forEach((key, k) => {
			const [kind = "", id = ""] = key.split(":")
			const part = `word/${kind}s.xml`
			const document = this.plan.translatedXml(part)
			let notes = this.translatedNotes.get(part)

			if (notes === undefined) this.translatedNotes.set(part, (notes = byId(document)))

			const note = notes.get(id)
			const drawings = document === undefined || note === undefined ? [] : elementsIn(document, note.node, isDrawing)

			if (document !== undefined && drawings.length > 0)
				this.addDrawings(
					this.context.atoms,
					document,
					drawings,
					keys.length === sources.length ? (elements[k] ?? []) : elements.flat(),
					[],
					this.doc.dirtyNotes.has(key)
				)
		})
	}

	private learnSource(pool: AtomPool, atom: Atom, document: XmlDocument, drawing: number, own: DrawnElement): void {
		const id = drawingId(document, drawing)

		if (id === undefined) return

		let drawings = this.sourceDrawings.get(pool)

		if (drawings === undefined) this.sourceDrawings.set(pool, (drawings = new Map()))

		drawings.set(id, { atom, document, drawing, ...own })
	}

	// The package entry a picture relationship's part is written as (its source entry, or one the write adds), and the
	// picture's own size.
	private pictureEntry(relationship: { target: string; external: boolean } | undefined): {
		readonly href: string
		readonly size: PictureSize | undefined
	} {
		if (relationship === undefined || relationship.external) throw new OdtWriteRefusal("drawing", "a picture held outside the file")

		const part = relationship.target.startsWith("/") ? relationship.target.slice(1) : `word/${relationship.target}`
		const translation = this.plan.translation
		const source = translation.media.get(part)

		if (source !== undefined) return { href: source, size: translation.pictureSizes?.get(source) ?? this.plan.pictureSizes.get(source) }

		const bytes = this.plan.edits.parts.get(part)

		if (bytes === undefined) throw new OdtWriteRefusal("drawing", "a picture whose part the edit does not hold")

		let href = this.pictureParts.get(part)

		if (href === undefined) {
			const extension = /\.([A-Za-z0-9]+)$/u.exec(part)?.[1]?.toLowerCase() ?? "png"

			const stem = `Pictures/${fnv(bytes).toString(16).padStart(8, "0")}${bytes.length.toString(16)}`
			const archive = this.plan.source.archive
			let crc: number | undefined

			// A picture the package already holds (a second insertion of it) is that entry; another one by the name
			// takes a free name.
			for (let k = 0; href === undefined; k++) {
				const name = `${stem}${k === 0 ? "" : `-${k}`}.${extension}`
				const entry = archive.get(name)
				const held = this.pictures.get(name)

				if (entry !== undefined) {
					crc ??= crc32(bytes)

					if (entry.uncompressedSize === bytes.length && entry.crc32 === crc) href = name
				} else if (held === undefined || equalBytes(held, bytes)) {
					href = name
					this.pictures.set(href, bytes)
				}
			}

			this.pictureParts.set(part, href)
		}

		return { href, size: pictureSize(bytes) }
	}

	// Line ends' draw:marker elements (Part 3 §16.45) the write adds to office:styles, by ST_LineEndType.
	private readonly markers = new Map<string, string>()
	private markerNames: Set<string> | undefined

	private marker(type: string): string {
		const known = this.markers.get(type)

		if (known !== undefined) return known

		const shape = MARKERS[type]

		if (shape === undefined) throw new OdtWriteRefusal("drawing", "a line end ODF has no marker for")

		if (this.markerNames === undefined) {
			const styles = this.plan.stylesDocument
			const namespaces = new Namespaces(styles)

			this.markerNames = new Set()

			for (let node = styles.firstChildElement(styles.documentElement()); node >= 0; node = styles.nextSiblingElement(node)) {
				if (elementName(styles, namespaces, node) !== "office:styles") continue

				for (let child = styles.firstChildElement(node); child >= 0; child = styles.nextSiblingElement(child)) {
					if (elementName(styles, namespaces, child) === "draw:marker")
						this.markerNames.add(attributeOf(styles, namespaces, child, "draw:name") ?? "")
				}
			}
		}

		let name = shape.name

		for (let k = 2; this.markerNames.has(name); k++) name = `${shape.name}_${k}`

		this.markerNames.add(name)
		this.markers.set(type, name)
		this.styles.newCommon.push(
			`<draw:marker${this.styles.declarations} draw:name="${esc(name)}" draw:display-name="${esc(shape.name.replace(/_20_/gu, " "))}" svg:viewBox="${shape.viewBox}" svg:d="${shape.d}"/>`
		)

		return name
	}

	private levelIndents: Map<string, Map<number, PropertyValue>> | undefined

	private levelIndent(numId: string, ilvl: number): PropertyValue | undefined {
		if (this.levelIndents === undefined) {
			this.levelIndents = new Map()

			const numbering = this.plan.editedXml("word/numbering.xml")

			if (numbering !== undefined) {
				const root = numbering.documentElement()
				const abstracts = new Map<string, Map<number, PropertyValue>>()
				// The indents of the w:lvl in `parent`, over `levels`.
				const read = (parent: number, levels: Map<number, PropertyValue>): void => {
					for (let level = numbering.firstChildElement(parent); level >= 0; level = numbering.nextSiblingElement(level)) {
						if (numbering.localName(level) !== "lvl") continue

						const props: Props = new Map()
						const pPr = childNamed(numbering, level, "pPr")
						const ilvl = Number(numbering.attribute(level, "w:ilvl") ?? "0")

						if (pPr >= 0) readProps(numbering, pPr, props)

						const ind = props.get("ind")

						if (ind === undefined) levels.delete(ilvl)
						else levels.set(ilvl, ind)
					}
				}

				for (let child = numbering.firstChildElement(root); child >= 0; child = numbering.nextSiblingElement(child)) {
					if (numbering.localName(child) !== "abstractNum") continue

					const levels = new Map<number, PropertyValue>()

					read(child, levels)
					abstracts.set(numbering.attribute(child, "w:abstractNumId") ?? "", levels)
				}

				for (let child = numbering.firstChildElement(root); child >= 0; child = numbering.nextSiblingElement(child)) {
					if (numbering.localName(child) !== "num") continue

					const abstract = numbering.attribute(childNamed(numbering, child, "abstractNumId"), "w:val") ?? ""
					const levels = new Map(abstracts.get(abstract))

					// The levels of its own.
					for (const override of elementsOf(numbering, child))
						if (numbering.localName(override) === "lvlOverride") read(override, levels)

					this.levelIndents.set(numbering.attribute(child, "w:numId") ?? "", levels)
				}
			}
		}

		return this.levelIndents.get(numId)?.get(ilvl)
	}

	private sourceMarks: ReadonlyMap<string, string> | undefined
	private readonly origins = new Map<string, string | undefined>()

	// The style of the text:span at the content.xml offset a run's w:rsidR names (Translator: spans whose style says
	// what their WordprocessingML does not).
	private originStyle(rsid: string): string | undefined {
		if (this.origins.has(rsid)) return this.origins.get(rsid)

		const offset = Number.parseInt(rsid, 16)
		const units = this.plan.units
		let low = 0
		let high = units.length - 1
		let style: string | undefined

		while (low <= high) {
			const middle = (low + high) >> 1
			const unit = units[middle]

			if (unit === undefined) break
			if (unit.origin.end <= offset) low = middle + 1
			else if (unit.origin.start > offset) high = middle - 1
			else {
				const tree = this.plan.tree(unit)
				const node = elementAt(tree.document, offset - tree.shift)

				if (node >= 0 && elementName(tree.document, tree.namespaces, node) === "text:span")
					style = attributeNamed(tree, node, "text:style-name")

				break
			}
		}

		this.origins.set(rsid, style)

		return style
	}

	private restarts: ReadonlyMap<string, ListRestarts> | undefined
	private eFlow: ListFlow | undefined
	private tFlow: ListFlow | undefined

	private editedRestarts(): ReadonlyMap<string, ListRestarts> {
		return (this.restarts ??= listRestarts(this.plan.editedXml("word/numbering.xml")))
	}

	private editedFlow(): ListFlow {
		this.eFlow ??= listFlow(this.doc.eBody, this.doc.eBlocks, this.editedRestarts(), numId => this.isOutline(numId))

		return this.eFlow
	}

	private translatedFlow(): ListFlow {
		this.tFlow ??= listFlow(this.doc.tBody, this.doc.tBlocks, listRestarts(this.plan.translatedXml("word/numbering.xml")), numId =>
			this.isOutline(numId)
		)

		return this.tFlow
	}

	private isOutline(numId: string): boolean {
		return this.plan.translation.numbering.get(Number(numId))?.style === "\u0000outline"
	}

	// Whether a list of `numId` that says text:continue-numbering still starts anew after one of `preceding`: only a list
	// of its own style is continued (that of one several styles number may be either).
	private startsAnew(preceding: string | undefined, numId: string): boolean {
		return (
			preceding === undefined || (!this.sharedList(preceding) && this.listTarget(preceding)?.style !== this.listTarget(numId)?.style)
		)
	}

	private sharedList(numId: string): boolean {
		return this.plan.translation.numbering.get(Number(numId))?.shared === true
	}

	// The start tag of a kept outermost text:list whose first paragraph is `paragraph` (`source` in the translation), where
	// how it continues (Part 3 §19.785, §19.786) is no longer what the edit says: a new list, the preceding list's
	// continuation, or the continuation of the last list of its w:num before it. One the edit left going on as it did
	// keeps its tag, whatever that says of it to another reader.
	// (Its first numbered one: an unnumbered entry may open it, text:list-header.)
	private listContinuation(tree: UnitTree, source: number, paragraph: number, node = tree.node): Replacement | undefined {
		const document = tree.document
		const numId = numIdOf(this.doc.eBody, paragraph)

		if (node < 0 || numId === undefined || elementName(document, tree.namespaces, node) !== "text:list") return undefined

		const preceding = this.precedingList(paragraph)
		const from = this.continuedList(paragraph)
		const continues = from !== undefined
		const continueList = attributeOf(document, tree.namespaces, node, "text:continue-list")
		const stays = continueList === undefined || !this.goneLists.has(continueList)
		const continueNumbering = attributeOf(document, tree.namespaces, node, "text:continue-numbering") === "true"
		// The list before it is the one it continues, and text:continue-numbering says so.
		const near = continues && preceding === from && !this.sharedList(from)

		const same =
			stays &&
			sameFlow(
				{ flow: this.translatedFlow(), document: this.doc.tBody, paragraph: source },
				{ flow: this.editedFlow(), document: this.doc.eBody, paragraph }
			)

		// text:continue-numbering means what it did only where the style tells what the list goes on from.
		if (same && (continueList !== undefined || !continueNumbering || near || (!continues && this.startsAnew(preceding, numId))))
			return undefined

		if (
			continueList !== undefined
				? continues && stays && (!near || this.cellLists.has(continueList))
				: continueNumbering
					? near
					: !continues
		)
			return undefined

		const id = continues && !near && this.context.continuesLists ? this.emitter.listIdOf(from) : undefined

		// No list to name: it says what it said.
		if (same && continues && id === undefined) return undefined

		const stated = continues && (preceding === from || id !== undefined)

		// Another list's count taken over without a form here is written as a list of its own: the proof tells what shows.
		if (from === numId && !stated)
			throw new OdtWriteRefusal(
				"list",
				this.context.continuesLists
					? "a list continuing one that another list interrupts"
					: "a list continuing one another list interrupts, in an ODF 1.0 or 1.1 document: text:list has only text:style-name and text:continue-numbering there (ODF 1.1 and 1.0 second edition §4.3.1); text:continue-list is new in ODF 1.2 (Part 1 §19.780, Appendix G.1)"
			)

		const open = decodeUtf8(document.raw(node).subarray(0, document.openEnd(node) - document.start(node)))
		let tag = open

		for (const attribute of document.attributes(node)) {
			const canonical = canonicalAttribute(tree.namespaces, node, attribute.name)

			if (canonical === "text:continue-list" || canonical === "text:continue-numbering")
				tag = tag.replace(new RegExp(`\\s${attribute.name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, "u"), "")
		}

		const own = attributeNamed(tree, node, "text:style-name")
		const style = this.listTarget(numId)?.style

		// Without the list it names, one of another style than its numbering's is of that style.
		if (id === undefined && own !== undefined && style !== undefined && style !== "" && own !== style)
			tag = startTagOf(tree, node, tag, new Map([["text:style-name", style]]))

		const prefix = document.prefix(node)
		const name = (local: string): string => `${prefix === "" ? "" : `${prefix}:`}${local}`
		const added = !stated ? "" : id === undefined ? ` ${name("continue-numbering")}="true"` : ` ${name("continue-list")}="${esc(id)}"`
		const close = tag.endsWith("/>") ? tag.length - 2 : tag.length - 1
		const start = document.start(node) + tree.shift

		// Up to its close: a later list that continues it gives it an xml:id there (sourceListId).
		return {
			start,
			end: document.openEnd(node) + tree.shift - (document.isSelfClosing(node) ? 2 : 1),
			text: `${tag.slice(0, close)}${added}`
		}
	}

	// The xml:ids of table cells' lists written so far that stay, and of those that go.
	private readonly cellLists = new Set<string>()
	private readonly goneLists = new Set<string>()
	// Source lists taken out whole so far, by where they start.
	private readonly removedLists = new Set<number>()
	// By w:num, the last list of a cell written so far that stays: where it is, and its xml:id (one it takes when asked).
	private readonly cellListOf = new Map<string, { readonly at: number; readonly id: () => string }>()

	// Notes the lists in `node`, which goes or is written anew.
	private listsGone(tree: UnitTree, node: number): void {
		if (this.mode.prove || indexOf(tree.document.raw(node), LIST, 0) < 0) return

		const visit = (element: number): void => {
			const id =
				elementName(tree.document, tree.namespaces, element) === "text:list"
					? attributeOf(tree.document, tree.namespaces, element, "xml:id")
					: undefined

			if (id !== undefined) this.goneLists.add(id)

			for (const child of elementsOf(tree.document, element)) visit(child)
		}

		visit(node)
	}

	// The start tags of a cell's lists that stay in their elements (`emitters`: its blocks', of the edited blocks
	// `pairs` and `inserted` give, those of `eBlocks` in order without them), as they continue in the edit; undefined
	// where a list lost all its items, or continues one it cannot name.
	private listTags(
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		tree: UnitTree,
		emitters: readonly number[],
		pairs?: readonly number[],
		inserted?: ReadonlyMap<number, readonly number[]>
	): Replacement[] | undefined {
		const document = tree.document
		const lists = new Map<number, number[]>()
		// Each list's first block in the translation, its first numbered one where it has any.
		const sources = new Map<number, number>()

		for (let k = -1; k < emitters.length; k++) {
			const list = cellList(tree, emitters[Math.max(0, k)] ?? -1)

			if (list < 0) continue

			const places = lists.get(list) ?? []
			const paired = k < 0 ? -1 : pairs === undefined ? k : (pairs[k] ?? -1)

			lists.set(list, places)

			const source = tBlocks[Math.max(0, k)] ?? -1

			if (numIdOf(this.doc.tBody, sources.get(list) ?? -1) === undefined) sources.set(list, source)
			if (paired >= 0) places.push(paired)

			appendAll(places, inserted?.get(k) ?? [])
		}

		const out: Replacement[] = []
		const known: (() => void)[] = []

		for (const [list, places] of lists) {
			const at = document.start(list) + tree.shift
			let patch: Replacement | undefined

			if (places.length === 0) return undefined

			this.writingAt = at

			try {
				const first = places.find(place => numIdOf(this.doc.eBody, eBlocks[place] ?? -1) !== undefined) ?? places[0]

				patch = this.listContinuation(tree, sources.get(list) ?? -1, eBlocks[first ?? -1] ?? -1, list)
			} catch (error) {
				if (!(error instanceof OdtWriteRefusal)) throw error

				return undefined
			}

			let id = attributeOf(document, tree.namespaces, list, "xml:id")
			let named = (): string => id ?? ""

			// A later list may continue it: it takes an id then.
			if (id === undefined && this.context.continuesLists) {
				const mark = this.content.lists.mark()
				const end = document.openEnd(list) + tree.shift - (document.isSelfClosing(list) ? 2 : 1)

				patch =
					patch === undefined
						? { start: end, end, text: ListIds.markup(mark) }
						: { ...patch, text: `${patch.text}${ListIds.markup(mark)}` }
				named = () => (id ??= this.content.lists.id(mark))
			}

			if (patch !== undefined) out.push(patch)

			known.push(() => {
				if (id !== undefined) this.cellLists.add(id)
				if (id === undefined && !this.context.continuesLists) return

				for (const place of places) {
					const numId = numIdOf(this.doc.eBody, eBlocks[place] ?? -1)

					if (numId !== undefined) this.cellListOf.set(numId, { at, id: named })
				}
			})
		}

		for (const note of known) note()

		return out
	}

	// Lists of cells written anew that say text:continue-numbering where the reader starts them anew, by first paragraph.
	private readonly restated = new Set<number>()

	// Notes those of a cell the edit left going on as they did: another reader may go on counting there (LibreOffice
	// does where only lists of other styles come between).
	private carryLists(tDoc: XmlDocument, tc: number, eDoc: XmlDocument, ec: number, tree: UnitTree, cell: number): void {
		if (this.mode.prove || eDoc !== this.doc.eBody || cell < 0 || indexOf(tree.document.raw(cell), LIST, 0) < 0) return

		const emitters = cellEmitters(tree, cell) ?? []
		const tBlocks = blocksIn(tDoc, tc)
		const eBlocks = blocksIn(eDoc, ec)
		const seen = new Set([-1])

		if (emitters.length !== tBlocks.length) return

		emitters.forEach((node, k) => {
			const list = cellList(tree, node)
			const source = tBlocks[k] ?? -1
			const paragraph = eBlocks[k] ?? -1

			if (seen.has(list)) return

			seen.add(list)

			const own = paragraph < 0 ? undefined : numIdOf(eDoc, paragraph)

			if (
				own !== undefined &&
				attributeOf(tree.document, tree.namespaces, list, "text:continue-numbering") === "true" &&
				this.startsAnew(this.precedingList(paragraph), own) &&
				sameFlow(
					{ flow: this.translatedFlow(), document: tDoc, paragraph: source },
					{ flow: this.editedFlow(), document: eDoc, paragraph }
				)
			)
				this.restated.add(paragraph)
		})
	}

	// The start tags of the lists in a row's cells that stay as they are, those of the tables in them too.
	private keptRowLists(tDoc: XmlDocument, tr: number, eDoc: XmlDocument, er: number, tree: UnitTree, sourceRow: number): Replacement[] {
		const out: Replacement[] = []

		if (this.mode.prove || eDoc !== this.doc.eBody || indexOf(tree.document.raw(sourceRow), LIST, 0) < 0) return out

		const tCells = cellsOf(tDoc, tr)
		const eCells = cellsOf(eDoc, er)

		for (const { tc, cell } of sourceCellsOf(tDoc, tr, tree, sourceRow))
			if (!cell.covered) appendAll(out, this.keptCellLists(eCells[tCells.indexOf(tc)] ?? -1, tDoc, tc, tree, cell.node))

		return out
	}

	private keptCellLists(ec: number, tDoc: XmlDocument, tc: number, tree: UnitTree, cell: number): Replacement[] {
		if (this.mode.plainLists) return []

		const eDoc = this.doc.eBody
		const holds = elementsOf(tree.document, cell).some(child =>
			/^(?:text:list|table:table)$/u.test(elementName(tree.document, tree.namespaces, child))
		)
		const emitters = holds ? cellEmitters(tree, cell) : undefined

		if (emitters === undefined) return []

		const tBlocks = blocksIn(tDoc, tc)
		const eBlocks = blocksIn(eDoc, ec)

		if (emitters.length !== eBlocks.length || tBlocks.length !== eBlocks.length) return []

		const out = this.listTags(tBlocks, eBlocks, tree, emitters) ?? []

		emitters.forEach((node, k) => {
			if (elementName(tree.document, tree.namespaces, node) === "table:table")
				appendAll(out, this.keptTableLists(tDoc, tBlocks[k] ?? -1, eBlocks[k] ?? -1, tree, node))
		})

		return out
	}

	// The start tags of the lists in a table that stays as it is, where lists before them changed.
	private keptTableLists(tDoc: XmlDocument, t: number, e: number, tree: UnitTree, node: number): Replacement[] {
		const eDoc = this.doc.eBody
		const out: Replacement[] = []

		if (this.mode.prove || tDoc.localName(t) !== "tbl" || indexOf(tree.document.raw(node), LIST, 0) < 0) return out

		const tRows = rowsOf(tDoc, t)
		const eRows = rowsOf(eDoc, e)
		let index = 0

		for (const { node: row, repeat } of sourceRowsOf(tree, node)) {
			if (repeat === 1) appendAll(out, this.keptRowLists(tDoc, tRows[index] ?? -1, eDoc, eRows[index] ?? -1, tree, row))

			index += repeat
		}

		return out
	}

	// The w:num numbering the last list paragraph before a top-level paragraph of the edited body (in tables too):
	// the list text:continue-numbering continues (Part 3 §19.786), in the edit's order whatever order it is written in.
	private precedingList(paragraph: number): string | undefined {
		return this.editedFlow().before.get(paragraph)
	}

	// The w:num whose count a list starting at `paragraph` of the edited body goes on with: its own where that numbered
	// before, else another of its definition (ECMA-376 Part 1 §17.9.16) and list style where a level it does not start
	// anew (w:startOverride) counts. Undefined for a list that starts there.
	private continuedList(paragraph: number): string | undefined {
		const flow = this.editedFlow()
		const numId = numIdOf(this.doc.eBody, paragraph)

		if (numId === undefined || !flow.before.has(paragraph)) return undefined
		if (flow.first.get(numId) !== paragraph) return numId

		const over = flow.over.get(paragraph)
		const style = this.listTarget(numId)?.style

		if (over === undefined || style === undefined || this.listTarget(over.from)?.style !== style) return undefined

		const levels = this.plan.sheet.listStyle(style, "content")?.levels

		return over.levels.some(ilvl => levels?.get(ilvl + 1)?.kind !== "bullet") ? over.from : undefined
	}

	// Where the markup being written goes in content.xml (a list continuing one kept before it looks there).
	private writingAt = -1
	// The end of the last source table a region written anew kept so far: what follows it may continue its cells' lists.
	private tablesTo = -1

	// The xml:ids sourceListId gave source lists without one, by where they go.
	private readonly givenIds = new Map<number, string>()

	// The xml:id of the last source list before the markup being written that numbers with `numId`, given one where
	// it has none (its start tag gains it); undefined where no such list is kept.
	private sourceListId(numId: string): string | undefined {
		const doc = this.doc

		for (let index = this.plan.units.length - 1; index >= 0; index--) {
			const unit = this.plan.units[index]

			if (unit === undefined || unit.origin.count === 0 || unit.origin.end > this.writingAt) continue

			let numbers = false

			for (let k = unit.origin.first; k < unit.origin.first + unit.origin.count && !numbers; k++) {
				const block = doc.tBlocks[k] ?? -1

				numbers = block >= 0 && numIdOf(doc.tBody, block) === numId
			}

			const segment = this.segmentOf.get(unit)
			// Among the lists of a table's cells, where the table stays as it is.
			const inCell = numbers || segment?.kind !== "kept" ? undefined : this.lastCellList(unit, numId)

			if (!numbers && inCell === undefined) continue

			const tree = this.plan.tree(unit)
			const document = tree.document
			const list = inCell ?? tree.node

			if (list < 0 || elementName(document, tree.namespaces, list) !== "text:list") return undefined

			if (this.removedLists.has(document.start(list) + tree.shift)) continue

			const known = attributeOf(document, tree.namespaces, list, "xml:id")

			if (known !== undefined) return known

			const at = document.openEnd(list) + tree.shift - (document.isSelfClosing(list) ? 2 : 1)
			const given = this.givenIds.get(at)

			if (given !== undefined) return given

			const id = this.content.registry.name("list", true)

			this.givenIds.set(at, id)

			// Part of the unit's segment (a kept one grows by it), or of the one it will be.
			const patch = { start: at, end: at, text: ` xml:id="${esc(id)}"` }

			if (segment !== undefined) this.content.replacements.push({ ...patch, segment: segment.id })
			else {
				const patches = this.unitPatches.get(unit.index) ?? []

				patches.push(patch)
				this.unitPatches.set(unit.index, patches)
			}

			return id
		}

		return undefined
	}

	// The last outermost list in the cells of a unit's tables that numbers with `numId`.
	private lastCellList(unit: Unit, numId: string): number | undefined {
		const { tBody, tBlocks } = this.doc
		const { start, end, first, count } = unit.origin

		if (indexOf(this.plan.contentBytes.subarray(start, end), LIST, 0) < 0) return undefined

		const tree = this.plan.tree(unit)
		let found: number | undefined
		const visit = (t: number, table: number): void => {
			const rows = rowsOf(tBody, t)
			let index = 0

			for (const { node: row, repeat } of sourceRowsOf(tree, table)) {
				// (A repeated row is one element for several lists.)
				for (const { tc, cell } of repeat === 1 ? sourceCellsOf(tBody, rows[index] ?? -1, tree, row) : []) {
					const emitters = cellEmitters(tree, cell.node) ?? []
					const blocks = blocksIn(tBody, tc)

					if (emitters.length !== blocks.length) continue

					blocks.forEach((block, k) => {
						const node = emitters[k] ?? -1

						if (tBody.localName(block) === "tbl") visit(block, node)
						else if (numIdOf(tBody, block) === numId && cellList(tree, node) >= 0) found = cellList(tree, node)
					})
				}

				index += repeat
			}
		}

		for (let k = 0; k < count; k++) {
			const t = tBlocks[first + k] ?? -1
			const node = tree.emitters?.[k] ?? -1

			if (node >= 0 && tBody.localName(t) === "tbl" && elementName(tree.document, tree.namespaces, node) === "table:table")
				visit(t, node)
		}

		return found
	}

	// The value a w:num restarts a level at; undefined where that is its list style level's own start value, which a new
	// text:list starts at by itself (Lists writes each later list of a style with those), unless it goes on (`continued`).
	private levelStart(numId: string, ilvl: number, continued: boolean): number | undefined {
		const start = this.editedRestarts().get(numId)?.starts.get(ilvl)
		const known = this.plan.translation.numbering.get(Number(numId))

		if (start === undefined || continued || known === undefined) return start

		const sheet = this.plan.sheet
		const style = known.style === "\u0000outline" ? sheet.outlineStyle : sheet.listStyle(known.style, known.scope)

		return start === levelStart(style?.levels.get(ilvl + 1)) ? undefined : start
	}

	// The list style a w:num is an instance of, for text of `stream`: the translation's where that text sees it, or one
	// written there (a list the edit made, or one whose automatic style is the other stream's).
	private listTarget(numId: string, stream: Stream = this.content): ListTarget | undefined {
		const scope: StyleScope = stream === this.content ? "content" : "styles"
		const sheet = this.plan.sheet
		const seen = (list: { readonly style: string; readonly scope: StyleScope }): boolean => {
			const style = sheet.listStyle(list.style, scope)

			return style !== undefined && style === sheet.listStyle(list.style, list.scope)
		}
		const known = this.plan.translation.numbering.get(Number(numId))

		if (known !== undefined) {
			if (known.style === "\u0000outline") return { style: "", outline: true }
			if (seen(known)) return { style: known.style, outline: false }
		}

		const key = `${scope}\u0000${numId}`
		const made = this.newLists.get(key)

		if (made !== undefined) return made

		const numbering = this.plan.editedXml("word/numbering.xml")

		if (numbering === undefined) return undefined

		const list = newListStyle(
			numbering,
			numId,
			this.plan.translation,
			seen,
			stream.registry,
			stream === this.content ? this.context.fonts : this.stylesFonts,
			stream.declarations
		)

		if (list === undefined) return undefined

		this.newLists.set(key, list)

		return list
	}

	// A step is taken that the save can do without (WriteMode.plain).
	private optional(): void {
		if (this.tries !== undefined) this.tries.taken = true
	}

	async run(job: RtfJob | undefined): Promise<WriteResult> {
		const plan = this.plan
		const doc = this.doc

		await turn(job)
		this.pageSetup()
		this.changedListStyles()
		this.changedCommonStyles()
		this.restyledAutomatic()

		const tKeys = doc.keys(doc.tBody, doc.tBlocks, false)

		await turn(job)

		const eKeys = doc.keys(doc.eBody, doc.eBlocks, true)

		await turn(job)

		if (!this.mode.prove) this.keyCarriers(tKeys, eKeys)

		const match = this.aroundLocked(tKeys, eKeys, matchBlocks(tKeys, eKeys))

		await turn(job)

		if (!this.mode.prove) {
			this.matched = match
			// In eachSection the blocks that name a page style are told theirs.
			if (!this.mode.eachSection) this.startSections(match)

			this.findCarriers(match)

			if (!this.mode.eachSection) this.renamePages(match)
		}

		for (const block of doc.unstarted.keys()) {
			const at = doc.tIndex(block)
			const edited = at < 0 ? -1 : (match[at] ?? -1)

			if (edited >= 0 && this.unstart(block, doc.eBlocks[edited] ?? -1)) match[at] = -1
		}

		const spacing = plan.translation.tableSpacing

		if (spacing !== undefined) {
			// A paragraph of which the drop cap alone changed is the one it was, as pairBlocks has it.
			const bare = (key: string): string => key.slice(key.indexOf("+") + 1)
			const capped = tKeys.some(key => key.includes("+")) ? matchBlocks(tKeys.map(bare), eKeys.map(bare)) : match
			const tables = new TableSpacing(
				doc,
				spacing,
				match.map((at, t) => (at < 0 && tKeys[t]?.includes("+") === true ? (capped[t] ?? -1) : at)),
				this.context.chains,
				(was, now) => pairTables(doc.tBody, was, doc.eBody, now),
				this.mode.plain === true ? undefined : this.context.sourceChains
			)

			if (tables.restyled) this.optional()

			this.tableSpacing = tables
			this.context.tableSpacing = (document, paragraph) => tables.shift(document, paragraph)
			this.context.spaceOf = (document, table) => (document === doc.eBody ? tables.tables.get(table) : undefined)
		}

		// Units kept as they are: every block matched, in order, with nothing inserted between.
		const kept = new Map<number, { from: number; to: number }>()
		// A text:section's blocks are those of its own section in the edit, whatever was put beside or into it.
		const held = this.mode.prove ? new Map<number, { from: number; to: number }>() : this.heldSections()
		const next = [...held.values()]
		let past = 0

		for (const unit of plan.units) {
			const { first, count } = unit.origin

			if (count === 0) continue
			if (job?.due() === true) await turn(job)

			const from = match[first] ?? -1
			let ok = !this.mode.prove && !this.mode.forced.has(unit.index)
			const own = held.get(unit.index)

			if (own !== undefined) {
				next.shift()
				past = own.to
				ok &&= from === own.from && from + count === own.to
			} else if (from < past || from + count > (next[0]?.from ?? Infinity)) ok = false

			// One element with the paragraph before it, whose mark a deletion took.
			if (ok && from > 0 && hasDeletedMark(doc.eBody, doc.eBlocks[from - 1] ?? -1)) ok = false

			for (let k = 0; ok && k < count; k++)
				if (match[first + k] !== from + k || from < 0 || this.tableSpacing?.respaced.has(doc.eBlocks[from + k] ?? -1) === true)
					ok = false

			const lossy = this.mode.prove ? this.plan.lossy(unit) : undefined

			// A section's carrier, read again: written only where the edit changed it.
			const carrier = isCarrier(unit)

			if (!ok && this.mode.prove && (carrier || lossy !== undefined || this.locksAlways(unit))) {
				// Gate 1 locks what it cannot rewrite, and leaves it as it is.
				if (!carrier) this.failed.set(unit.index, lossy ?? this.plan.tree(unit).structuralOpaque ?? "structure")

				ok = from >= 0 && [...Array(count).keys()].every(k => match[first + k] === from + k)
				unit.tree = undefined
			}

			if (ok) kept.set(unit.index, { from, to: from + count })
		}

		if (!this.mode.prove) this.findStanding(match, kept)

		// Regions between kept units.
		const regions: Region[] = []
		let pending: Unit[] = []
		let previousEnd = 0
		let previous: Unit | undefined
		// Where the last kept unit ends, in the translation's blocks and the edit's.
		let keptTo = { t: 0, e: 0 }
		const flush = (nextFrom: number, nextAt: () => number, following?: Unit): void => {
			const units = pending.filter(unit => unit.origin.count > 0)

			if (units.length > 0 || nextFrom > previousEnd) {
				if (this.mode.prove) {
					for (const unit of units) {
						regions.push({ units: [unit], from: kept.get(unit.index)?.from ?? -1, to: -1, at: unit.origin.start })
					}
				} else {
					regions.push({
						units,
						from: previousEnd,
						to: nextFrom,
						at: units[0]?.origin.start ?? nextAt(),
						beside: [previous, following]
					})
				}
			}

			pending = []
		}

		for (const unit of plan.units) {
			const span = kept.get(unit.index)

			if (unit.origin.count === 0) {
				pending.push(unit)

				continue
			}

			const own = held.get(unit.index)

			if (span === undefined && own !== undefined) {
				flush(own.from, () => this.anchorStart(unit))
				regions.push({ units: [unit], from: own.from, to: own.to, at: unit.origin.start })
				previousEnd = own.to
				previous = undefined

				continue
			}

			if (span === undefined) {
				pending.push(unit)

				continue
			}

			flush(span.from, () => this.anchorStart(unit), unit)
			previousEnd = span.to
			previous = unit

			const breaks = this.edgeBreaks(unit, span.from, match, keptTo)

			keptTo = { t: unit.origin.first + unit.origin.count, e: span.to }
			this.segment({ start: unit.origin.start, end: unit.origin.end, kind: "kept", units: [unit], from: span.from, to: span.to }, [
				...this.fixedTables(unit).filter(fixed => !breaks.some(patch => patch.start === fixed.start)),
				...breaks,
				...this.framePatches(unit)
			])
		}

		flush(doc.eBlocks.length, () => plan.units[plan.units.length - 1]?.origin.end ?? plan.textStart())

		for (const region of regions) {
			if (job?.due() === true) await turn(job)

			// What was parsed of the region's sources is not needed past it.
			for (const done of this.released.splice(0)) done.tree = undefined
			for (const [id, { atom }] of this.sourceDrawings.get(this.context.atoms) ?? [])
				if (atom.used) this.sourceDrawings.get(this.context.atoms)?.delete(id)

			appendAll(this.released, region.units)

			if (this.mode.prove) {
				const unit = region.units[0]

				if (unit === undefined) continue

				try {
					await this.proveUnit(unit, job)
				} catch (error) {
					if (!(error instanceof OdtWriteRefusal)) throw error

					this.failed.set(unit.index, error.message)
				}

				continue
			}

			const lines = new Map<string, StatedLine | undefined>()

			this.context.paragraphLineNear = (side, reading) => {
				const key = `${side} ${reading}`

				if (!lines.has(key)) lines.set(key, this.paragraphLine(region, side, reading))

				return lines.get(key)
			}
			this.writeRegion(region)
		}

		this.context.paragraphLineNear = undefined
		await this.writeStories(job)
		this.fixRegionTables()
		this.placeSpacers()
		this.writeMirror()
		this.writeEvenAndOdd()
		this.placePageStyles()
		this.writeNotes()
		this.recordChanges()

		if (this.newMasters.length > 0 && this.masterAt !== undefined) {
			// Each copy as its master is written: with the edit's headers and footers in it.
			const bytes = this.plan.stylesBytes
			const copies = this.newMasters.map(master => {
				let markup = ""
				let at = master.start

				const own = [...this.styles.replacements].filter(item => item.start >= master.start && item.end <= master.end)
				// A table a rewritten header writes anew needs no restyling.
				const extra = master.extra.filter(fix => !own.some(item => item.start < fix.end && fix.start < item.end))
				const regions = master.regions.map(region => ({ start: region.at, end: region.at, text: this.regionCopy(region) }))

				for (const replacement of inOrder([...own, ...extra, ...regions])) {
					markup += decodeUtf8(bytes.subarray(at, replacement.start)) + replacement.text
					at = replacement.end
				}

				markup += decodeUtf8(bytes.subarray(at, master.end))

				// An empty element opened for them.
				if (regions.length > 0) markup = markup.replace(/^(<([^\s/>]+)[^>]*?)\s*\/>(.*)$/su, "$1>$3</$2>")

				return this.copiedMarkup(
					markup
						.replace(
							/^(<[^>]*?\bstyle:name=")[^"]*(")/u,
							(_match, open: string, close: string) => `${open}${esc(master.name)}${close}`
						)
						.replace(/\s[A-Za-z0-9_.-]*:?display-name="[^"]*"/u, "")
						// A copy on a page layout of its own names it.
						.replace(/^(<[^>]*?\s[A-Za-z0-9_.-]*:?page-layout-name=")[^"]*(")/u, (whole, open: string, close: string) =>
							master.layout === undefined ? whole : `${open}${esc(master.layout)}${close}`
						)
						.replace(/^(<[^>]*?\s[A-Za-z0-9_.-]*:?next-style-name=")[^"]*(")/u, (whole, open: string, close: string) =>
							master.next === undefined ? whole : `${open}${esc(master.next)}${close}`
						)
				)
			})

			this.styles.replacements.push({ start: this.masterAt, end: this.masterAt, text: copies.join("") })
		}

		const replacements = this.content.all()
		const content = this.content.output(replacements)
		const styles = this.styles.output()
		const bytes = content ?? plan.contentBytes

		this.segments.sort((a, b) => a.start - b.start)
		this.replaced = replacements

		return {
			content: bytes,
			styles,
			segments: movedAll(this.segments, replacements),
			written: this.written,
			failed: this.failed,
			failedBlocks: this.failedBlocks,
			failedParagraphs: this.failedParagraphs,
			pictures: this.pictures,
			pictureParts: this.pictureParts,
			contentChanged: content !== undefined || styles !== undefined
		}
	}

	// A copy of styles.xml's markup. Identifiers stay the source's own: a copy holding them would repeat them. Its tracked
	// changes, which its marks name, take new ones.
	private copiedMarkup(markup: string): string {
		const changeIds = new Map<string, string>()
		const renamed = (_whole: string, lead: string, id: string): string => {
			const known = changeIds.get(id) ?? this.changeId()

			changeIds.set(id, known)

			return `${lead}${known}`
		}

		return (
			markup
				.replace(/<(?:[A-Za-z0-9_.-]+:)?changed-region\s[^>]*>|\s(?:xml:id|[A-Za-z0-9_.-]+:id)="[^"]*"/gu, (found: string) =>
					found.startsWith("<") ? found.replace(/(:id=")([^"]*)/gu, renamed) : ""
				)
				.replace(/(change-id=")([^"]*)/gu, (whole, lead: string, id: string) =>
					changeIds.has(id) ? renamed(whole, lead, id) : whole
				)
				// A link the copy writes states its kind (xlink:type is required, Part 3 text:a).
				.replace(/<(text:a)(?![^>]*\sxlink:type=)(?=[\s>])/gu, '<$1 xlink:type="simple"')
		)
	}

	// The text:sections with columns of their own, by unit: the edited blocks [from, to) of the section each is in the edit
	// (their order is the source's, Part 3 §5.4: no edit adds or removes one). None where one cannot be told.
	private heldSections(): Map<number, { from: number; to: number }> {
		const { tBody, eBody } = this.doc
		const held = new Map<number, { from: number; to: number }>()
		const source = this.sourceSections
		const edited = this.editedSections ?? []

		if (edited.length < 2 || source.length < 2) return held

		const was = sectionSpans(tBody, source, block => this.doc.tIndex(block), this.doc.tBlocks.length)
		const now = sectionSpans(eBody, edited, block => this.doc.eIndex(block), this.doc.eBlocks.length)
		const layouts = this.plan.translation.sections
		// Those on the page before them, in order, and those that open their page, where no break was put into one.
		const continued = now.filter((_span, e) => startsContinuous(eBody, edited[e] ?? -1))
		const paired: ({ readonly from: number; readonly to: number } | undefined)[] = []
		const place = (k: number): number => (k < 0 ? -1 : edited.indexOf(this.sectionPairs.get(source[k] ?? -1) ?? -1))
		let passed = 0

		source.forEach((node, k) => {
			if (startsContinuous(tBody, node)) paired[k] = continued[passed++]
			else if (layouts[k]?.columned === true && (k === 0 || place(k - 1) >= 0) && place(k) > place(k - 1)) {
				// Breaks put into it make new sections of its first parts (stories/sections.ts insertSectionBreak).
				const [first, last] = [now[place(k - 1) + 1], now[place(k)]]

				if (first !== undefined && last !== undefined) paired[k] = { from: first.from, to: last.to }
			}
		})

		for (const unit of this.plan.units) {
			const { first, count } = unit.origin
			// Several where it holds others.
			const k = count === 0 ? -1 : was.findIndex(({ from }) => from === first)
			const last = k < 0 ? -1 : was.findIndex(({ to }, at) => at >= k && to === first + count)

			if (last < 0 || (startsContinuous(tBody, source[k] ?? -1) && passed !== continued.length)) continue

			const own = Array.from({ length: last - k + 1 }, (_unused, at) => paired[k + at])
			const span = { from: own[0]?.from ?? 0, to: own[last - k]?.to ?? 0 }

			if (span.from >= span.to || own.some((part, at) => at > 0 && part?.from !== own[at - 1]?.to)) continue

			const { document, namespaces, node } = this.plan.tree(unit)

			if (node >= 0 && elementName(document, namespaces, node) === "text:section") held.set(unit.index, span)
		}

		return held
	}

	// What the span proof reads (span.ts) where this write changed only some top-level blocks of the body, each
	// checked as the source has it; undefined leaves the save to the whole file's proof. Run before the plan's styles
	// are let go.
	spanPlan(result: WriteResult, odf: OdfPackage): SpanPlan | undefined {
		const plan = this.plan
		const doc = this.doc

		if (this.mode.prove || this.mode.forced.size > 0 || !result.contentChanged || !(result.content instanceof BytePieces))
			return undefined
		if (
			result.styles !== undefined ||
			result.pictures.size > 0 ||
			this.changes.length > 0 ||
			this.droppedChanges ||
			doc.tracking !== undefined ||
			doc.mirror !== undefined ||
			doc.evenAndOdd !== undefined
		)
			return undefined
		if (doc.masters.size > 0 || doc.forced.size > 0 || this.newLists.size > 0 || this.newMasters.length > 0) return undefined
		if (this.styles.newCommon.length > 0 || this.newCommonStyles.size > 0 || (plan.edits.removed?.length ?? 0) > 0) return undefined

		// Every part but the body as the translation has it.
		for (const [name, bytes] of plan.edits.parts) {
			if (name === BODY_PART || IGNORED_PARTS.has(name)) continue

			const before = plan.translation.parts.get(name)

			if (!(before instanceof Uint8Array) || !equalBytes(before, bytes)) return undefined
		}

		if (doc.tSection < 0 !== doc.eSection < 0) return undefined
		if (doc.tSection >= 0 && !equalBytes(doc.tBody.raw(doc.tSection), doc.eBody.raw(doc.eSection))) return undefined

		const sectioned = (document: XmlDocument, block: number | undefined): boolean => {
			if (block === undefined || document.localName(block) !== "p") return false

			const pPr = childNamed(document, block, "pPr")

			return pPr >= 0 && childNamed(document, pPr, "sectPr") >= 0
		}
		const dirty = new Set(this.replaced.map(replacement => replacement.segment ?? -1).filter(segment => segment >= 0))

		if (this.segments.filter(segment => segment.kind === "written" || dirty.has(segment.id)).length > MAX_SPAN_WINDOWS) return undefined

		const moved = new Map(result.segments.map(segment => [segment.id, segment]))
		const units = plan.units
		const unitAt = (offset: number): Unit | undefined => units.find(unit => unit.origin.start >= offset)
		const stateAt = (unit: Unit | undefined): string | undefined => (unit === undefined ? plan.translation.endState : unit.origin.state)
		const textEnd = plan.textStart()
		const frame = (root: Uint8Array): SpanFrame => {
			const containers = plan.contentBytes.subarray(plan.prologueEnd, textEnd)
			const names = [...decodeUtf8(containers).matchAll(/<([^\s/>]+)/gu)].map(match => match[1] ?? "")
			const open = new Uint8Array(root.length + containers.length)

			open.set(root)
			open.set(containers, root.length)

			return {
				open,
				close: encodeUtf8(
					`${[...names]
						.reverse()
						.map(name => `</${name}>`)
						.join("")}${plan.rootClose}`
				)
			}
		}
		const sourceFrame = frame(encodeUtf8(plan.rootOpen))
		const writtenFrame = frame(this.content.rootTag(this.replaced))
		const sourceStyles = { odf, sheet: plan.sheet, settings: { tabsRelativeToIndent: plan.tabsRelativeToIndent } }
		const windows: SpanWindow[] = []
		let cursor = 0

		for (const segment of [...this.segments].sort((a, b) => a.from - b.from || a.start - b.start)) {
			if (segment.from !== cursor || segment.to < segment.from) return undefined

			cursor = segment.to

			const window = segment.kind === "written" || dirty.has(segment.id)
			const first = segment.units[0]
			const last = segment.units[segment.units.length - 1]

			if (!window) {
				// A kept unit's blocks are the source's, byte for byte (matched by digest).
				for (let k = segment.from; k < segment.to; k++) {
					const edited = doc.eBlocks[k]
					const translated = doc.tBlocks[(first?.origin.first ?? 0) + k - segment.from]

					if (edited === undefined || translated === undefined || !sameBlock(doc.tBody, translated, doc.eBody, edited))
						return undefined
				}

				continue
			}

			// Where the window's source ends, the unit after it, and the translation's blocks it had.
			const sourceEnd = last?.origin.end ?? segment.start
			const after = unitAt(sourceEnd)
			const tFrom = first?.origin.first ?? after?.origin.first ?? doc.tBlocks.length
			const tTo = last === undefined ? tFrom : last.origin.first + last.origin.count
			const state = first === undefined ? stateAt(after) : first.origin.state

			if (state === undefined || stateAt(after) !== state) return undefined

			// No section ends in the window or at its edges (the block before it, the first after it).
			for (let k = Math.max(0, tFrom - 1); k <= tTo; k++) if (sectioned(doc.tBody, doc.tBlocks[k])) return undefined
			for (let k = segment.from; k < segment.to; k++) if (sectioned(doc.eBody, doc.eBlocks[k])) return undefined

			if (first !== undefined) {
				const source = plan.contentBytes.subarray(first.origin.start, sourceEnd)

				if (translateRun(sourceStyles, sourceFrame, source, state) === undefined) return undefined
			}

			const at = moved.get(segment.id)

			if (at === undefined) return undefined

			windows.push({ from: segment.from, to: segment.to, start: at.start, end: at.end, state })
		}

		if (cursor !== doc.eBlocks.length || windows.length === 0) return undefined

		// Where the written prologue ends: the source's, grown by what was written before it.
		let prologueEnd = plan.prologueEnd

		for (const replacement of this.replaced) {
			if (replacement.end <= plan.prologueEnd)
				prologueEnd += encodeUtf8(replacement.text).length - (replacement.end - replacement.start)
			else if (replacement.start < plan.prologueEnd) return undefined
		}

		return {
			windows,
			blocks: doc.eBlocks.length,
			frame: writtenFrame,
			prologueEnd,
			settings: sourceStyles.settings,
			stylesPart: plan.translation.parts.get("word/styles.xml") as Uint8Array | undefined
		}
	}

	// Gate 1 never tries a unit a rewrite would lose something of.
	private locksAlways(unit: Unit): boolean {
		const tree = this.plan.tree(unit)

		return tree.structuralOpaque !== undefined || tree.emitters === undefined
	}

	// The text:tracked-changes each rewritten header or footer starts with, by its region.
	private readonly storyRecords = new Map<number, string>()

	// Headers and footers the edit changed: each master page region's content written anew in styles.xml (its start
	// and end tags kept), with styles.xml's own automatic styles and font faces; what the edit left as it was (a
	// picture, a page number field...) copied as the region has it.
	private async writeStories(job: RtfJob | undefined): Promise<void> {
		const plan = this.plan

		for (const origin of plan.translation.origins) {
			if (origin.stream !== "styles.xml") continue

			const edited = plan.edits.parts.get(origin.part)
			const translated = plan.translation.parts.get(origin.part)

			if (!(translated instanceof Uint8Array)) continue

			const changed = edited !== undefined && !equalBytes(edited, translated)

			if (!changed && this.mode.stories !== true) continue

			const story = this.mode.regional === true ? this.regionStories.get(origin.part) : undefined

			// (One written anew goes with its page styles.)
			if (story !== undefined && story !== "blank" && story.region === undefined) continue
			if (job?.due() === true) await turn(job)

			try {
				this.writeStory(origin, translated)
			} catch (error) {
				// One the edit left stays as it is where it cannot be written.
				if (changed || !(error instanceof OdtWriteRefusal)) throw error
			}
		}
	}

	private writeStory(origin: OdtOrigin, translated: Uint8Array): void {
		const plan = this.plan
		const styles = plan.stylesDocument
		const namespaces = new Namespaces(styles)
		const node = elementAt(styles, origin.start)

		if (node < 0) throw new OdtWriteRefusal("header", "a header or footer the file has no content element for")
		if (origin.lossy.some(reason => LOCKING_REASONS.has(reason)))
			throw new OdtWriteRefusal("locked", `a header or footer the editor shows approximated (${origin.lossy.join(", ")})`)

		const tDoc = parseXml(translated)
		const eDoc = plan.editedXml(origin.part)

		if (eDoc === undefined) throw new OdtWriteRefusal("header", "the edit removed a header or footer")

		const tBlocks = elementsOf(tDoc, tDoc.documentElement())
		const eBlocks = elementsOf(eDoc, eDoc.documentElement())
		// The translator's own paragraphs around the region's (the spacing below a header or above a footer, a closing
		// paragraph) stay where they were.
		const tail = tBlocks.length - origin.first - origin.count

		if (eBlocks.length < origin.first + tail) throw new OdtWriteRefusal("header", "the edit removed the spacing of a header or footer")

		const blocks = eBlocks.slice(origin.first, eBlocks.length - tail)

		// A header's paragraphs are written anew, their spans not followed.
		this.refuseUntranslated(styles, namespaces, node, "styles")

		const tree: UnitTree = this.regionTree(styles, namespaces, node)
		const changes: string[] = []
		const emitter = new OdfEmitter(
			this.storyContext(changes, [{ tree, tDoc, tBlocks: tBlocks.slice(origin.first, origin.first + origin.count) }])
		)
		const text = emitter.blocks(eDoc, blocks)
		const records = storyRecords(styles, namespaces, node, this.styles.declarations, changes, text)

		if (records !== "") this.storyRecords.set(node, records)

		this.regionTexts.set(node, { records, text })

		if (styles.isSelfClosing(node)) {
			const open = decodeUtf8(styles.raw(node)).replace(/\s*\/>$/u, ">")

			this.styles.replacements.push({
				start: styles.start(node),
				end: styles.end(node),
				text: `${open}${records}${text}</${styles.name(node)}>`
			})
		} else this.styles.replacements.push({ start: styles.contentStart(node), end: styles.contentEnd(node), text: records + text })

		this.written += blocks.length
	}

	// What the edit wrote in each header or footer of the source.
	private readonly regionTexts = new Map<number, { readonly records: string; readonly text: string }>()

	// A master page region as a parsed source element (styles.xml is parsed whole: no shift).
	private regionTree(document: XmlDocument, namespaces: Namespaces, node: number): UnitTree {
		return {
			document,
			namespaces,
			node,
			shift: 0,
			emitters: undefined,
			elements: [],
			opaque: undefined,
			blockOpaque: undefined,
			structuralOpaque: undefined,
			structural: false
		}
	}

	// The emit context of a header or footer: styles.xml's scope, styles and faces; the atoms and paragraphs of the source's
	// (`regions`) it holds. `changes` takes the records of its tracked changes.
	private storyContext(changes: string[], regions: readonly StoryRegion[]): EmitContext {
		const pool = new AtomPool()
		const context: EmitContext = {
			...this.context,
			scope: "styles",
			// Headers' runs name no spans.
			tracksOrigin: () => false,
			registry: this.styles.registry,
			listIds: this.styles.lists,
			declarations: this.styles.declarations,
			fonts: this.stylesFonts,
			list: numId => this.listTarget(numId, this.styles),
			atoms: pool,
			paragraphSources: new Map(),
			links: new Map(),
			change: (kind, author, date, deleted) => this.recordChange(changes, this.styles.declarations, kind, author, date, deleted),
			picture: (document, drawing, text) => this.picture(document, drawing, this.styles, pool, text),
			group: (document, drawing, rtl, inText) => this.group(document, drawing, rtl, inText, this.styles, pool)
		}

		for (const region of regions) this.learnRegion(context, region)

		return context
	}

	private learnRegion(context: EmitContext, { tree, tDoc, tBlocks }: StoryRegion): void {
		const { document: styles, namespaces, node: region } = tree
		const pool = context.atoms
		const sources = { drawings: [] as SourceElement[], fields: [] as { name: string; bytes: string }[], paragraphs: [] as number[] }
		const deletions = deletionsOf(styles, namespaces, region)
		const repeats = new DeletionRepeats()
		// In the translation's order: what a deletion took stands where its change mark is.
		const walk = (at: number, inText: boolean): void => {
			for (let child = styles.firstChildElement(at); child >= 0; child = styles.nextSiblingElement(child)) {
				if (!repeats.step()) return

				const name = elementName(styles, namespaces, child)

				if (name.startsWith("draw:") || name.startsWith("dr3d:"))
					sources.drawings.push({ document: styles, namespaces, node: child })
				else if (KEPT_FIELDS.has(name) || otherPage(styles, namespaces, child, name))
					sources.fields.push({ name, bytes: decodeUtf8(styles.raw(child)) })
				else if (name === "text:page-number" || name === "text:page-count" || name === "text:tracked-changes") continue
				else if (name === "text:change") {
					const id = attributeOf(styles, namespaces, child, "text:change-id") ?? ""
					const deleted = deletions.get(id) ?? []

					repeats.within(id, () => {
						for (const [k, paragraph] of deleted.entries()) {
							if (repeats.spent) return

							// The first goes on in the paragraph the mark is in.
							if (k > 0 || !inText) sources.paragraphs.push(paragraph)

							walk(paragraph, true)
						}
					})
				} else {
					const paragraph = name === "text:p" || name === "text:h"

					if (paragraph) sources.paragraphs.push(child)

					walk(child, inText || paragraph)
				}
			}
		}

		walk(region, false)

		if (repeats.spent) for (const list of Object.values(sources)) list.length = 0

		const drawings: number[] = []
		const fields: string[] = []
		const paragraphs: number[] = []
		const collect = (at: number): void => {
			for (let child = tDoc.firstChildElement(at); child >= 0; child = tDoc.nextSiblingElement(child)) {
				const local = tDoc.localName(child)

				if (isDrawing(local)) drawings.push(child)
				else if (local === "fldSimple" && fieldAtom(tDoc, child)) fields.push(fieldKey(tDoc, child))
				else {
					if (local === "p") paragraphs.push(child)

					collect(child)
				}
			}
		}

		for (const block of tBlocks) {
			if (tDoc.localName(block) === "p") paragraphs.push(block)

			collect(block)
		}

		this.addDrawings(pool, tDoc, drawings, sources.drawings)
		pairFields(fields, sources.fields, pool)

		// The region's paragraphs pair with the translation's in order where they are as many.
		if (paragraphs.length === sources.paragraphs.length) {
			paragraphs.forEach((paragraph, k) => {
				const source = paragraphSource(tree, sources.paragraphs[k] ?? -1, tDoc, paragraph, this.context.chains)

				if (source !== undefined) context.paragraphSources.set(`${source.pPr}|${source.mark}|${sourcePlace(source)}`, source)
			})
		}
	}

	private readonly released: Unit[] = []
	private readonly bookmarkNames = new WeakMap<XmlDocument, Map<string, string>>()
	// Names given to comments written anew that had none, by w:id.
	private readonly commentNames = new Map<string, string>()

	// The segment each unit was kept or written in.
	private readonly segmentOf = new Map<Unit, Segment>()

	private segment(segment: Omit<Segment, "id">, replacements: Replacement[], whole = false): void {
		const id = this.segments.length

		const added: Segment = { ...segment, id }

		this.segments.push(added)

		for (const unit of segment.units) if (!this.segmentOf.has(unit)) this.segmentOf.set(unit, added)

		for (const replacement of replacements) this.content.replacements.push({ ...replacement, segment: id })

		// Start tags restyled within kept or in-place units (a whole rewrite writes them anew).
		if (!whole) {
			for (const unit of segment.units) {
				const carrier = this.emptied.get(unit.index)

				if (carrier !== undefined)
					this.content.replacements.push({
						start: unit.origin.start,
						end: unit.origin.start,
						text: this.carrierMarkup(carrier),
						segment: id
					})

				for (const replacement of this.unitPatches.get(unit.index) ?? [])
					this.content.replacements.push({ ...replacement, segment: id })
			}
		}
	}

	// A paragraph that only ends a section, with the page break the block after it shows.
	private carrierMarkup(carrier: number): string {
		const { eBody, eBlocks } = this.doc
		const parent = this.context.mapper.defaultParagraphStyle
		const breaks = this.carriers.get(carrier) === true && breaksPageBefore(eBody, eBlocks[this.doc.eIndex(carrier) + 1] ?? -1)
		const style = breaks
			? this.content.registry.style(
					"paragraph",
					"P",
					parent === undefined ? "" : ` style:parent-style-name="${esc(parent)}"`,
					'<style:paragraph-properties fo:break-after="page"/>'
				)
			: undefined

		return `<text:p${this.content.declarations}${style === undefined ? "" : ` text:style-name="${esc(style)}"`}/>`
	}

	// --- Regions ---

	// The deletions marked again that atomsOf read, and what those hold.
	private readonly repeats = new DeletionRepeats()
	private readonly repeated = new Map<string, readonly SourceElement[]>()

	private deletedAt(id: string): readonly SourceElement[] {
		const known = this.repeated.get(id)

		if (known !== undefined) return known

		const deleted = this.plan.deletedText(id)

		if (this.repeats.isRepeat) this.repeated.set(id, deleted)

		return deleted
	}

	private atomsOf(units: readonly Unit[]): void {
		const plan = this.plan
		const doc = this.doc
		const pool = this.context.atoms

		for (const unit of units) {
			if (this.learned.has(unit.index)) continue

			this.learned.add(unit.index)

			const tree = plan.tree(unit)
			const sources = {
				drawings: [] as SourceElement[],
				notes: [] as SourceElement[],
				fields: [] as { name: string; bytes: string }[],
				comments: [] as { bytes: string; name: string | undefined }[]
			}
			// In the translation's order: what a deletion took stands where its change mark is.
			const walk = ({ document, namespaces, node }: SourceElement): void => {
				for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
					if (!this.repeats.step()) return

					const name = elementName(document, namespaces, child)
					const element = { document, namespaces, node: child }
					const bytes = (): string => decodeUtf8(document.raw(child))

					if (name.startsWith("draw:") || name.startsWith("dr3d:")) sources.drawings.push(element)
					else if (name === "text:note") sources.notes.push(element)
					else if (KEPT_FIELDS.has(name)) sources.fields.push({ name, bytes: bytes() })
					else if (name === "office:annotation")
						sources.comments.push({ bytes: bytes(), name: attributeOf(document, namespaces, child, "office:name") })
					else if (name === "text:change") {
						const id = attributeOf(document, namespaces, child, "text:change-id") ?? ""

						this.repeats.within(id, () => {
							this.deletedAt(id).forEach(walk)
						})
					} else walk(element)
				}
			}

			this.repeats.spent = false

			if (tree.node >= 0) walk({ document: tree.document, namespaces: tree.namespaces, node: tree.document.documentElement() })
			if (this.repeats.spent) for (const list of Object.values(sources)) list.length = 0

			const drawings: number[] = []
			const notes: { readonly key: string; readonly label: string | undefined }[] = []
			const fields: string[] = []
			const comments: string[] = []
			const { first, count } = unit.origin

			for (let k = first; k < first + count; k++) {
				const block = doc.tBlocks[k]

				if (block === undefined) continue

				// In document order: drawings, note references and comment starts as the translator wrote them.
				const walk = (node: number): void => {
					for (let child = doc.tBody.firstChildElement(node); child >= 0; child = doc.tBody.nextSiblingElement(child)) {
						const local = doc.tBody.localName(child)

						if (isDrawing(local)) drawings.push(child)
						else if (local === "footnoteReference" || local === "endnoteReference") {
							notes.push({
								key: `${local === "footnoteReference" ? "footnote" : "endnote"}:${doc.tBody.attribute(child, "w:id") ?? ""}`,
								label:
									doc.tBody.attribute(child, "w:customMarkFollows") === "1"
										? customMarkOf(doc.tBody, node, child)?.text
										: undefined
							})
						} else if (local === "commentRangeStart") comments.push(`comment:${doc.tBody.attribute(child, "w:id") ?? ""}`)
						else if (local === "fldSimple" && fieldAtom(doc.tBody, child)) fields.push(fieldKey(doc.tBody, child))
						else walk(child)
					}
				}

				walk(block)
			}

			// Page-anchored frames before the unit sit in its first paragraph (placeAnchors).
			this.addDrawings(
				pool,
				doc.tBody,
				drawings,
				sources.drawings,
				this.anchorsBefore(unit).map(anchor => plan.tree(anchor.unit)),
				true,
				(bytes, drawing) => this.fixedFrameMarkup(bytes, drawing)
			)
			pairFields(fields, sources.fields, pool)
			if (notes.length === sources.notes.length)
				sources.notes.forEach(({ document, node }, k) => {
					const { key = "", label } = notes[k] ?? {}

					pool.add(key, { bytes: decodeUtf8(document.raw(node)), used: false, ...(label === undefined ? {} : { label }) })
				})
			this.learnNotes(
				notes.map(({ key }) => key),
				sources.notes
			)
			if (comments.length === sources.comments.length) {
				comments.forEach((key, k) => {
					const source = sources.comments[k]

					if (source !== undefined)
						pool.add(key, { bytes: source.bytes, ...(source.name === undefined ? {} : { name: source.name }), used: false })
				})
			}

			this.learnParagraphs(unit, tree)
		}
	}

	// The page-anchored frames (count-0 drawing units) right before a unit, in order, each with how many drawings its
	// translation is (a group: its members').
	private anchorsBefore(unit: Unit): readonly { readonly unit: Unit; readonly count: number }[] {
		let anchors = this.unitAnchors.get(unit.index)

		if (anchors !== undefined) return anchors

		anchors = []

		for (let index = unit.index - 1; index >= 0; index--) {
			const before = this.plan.units[index]

			if (before === undefined || before.origin.count > 0) break

			const tree = this.plan.tree(before)
			const count = tree.node < 0 ? 0 : drawnElements(tree, this.asOne).length

			if (count > 0) anchors.unshift({ unit: before, count })
		}

		this.unitAnchors.set(unit.index, anchors)

		return anchors
	}

	private readonly unitAnchors = new Map<number, { readonly unit: Unit; readonly count: number }[]>()

	// Whether a source group is one drawing of the translation (Frames.translate).
	private readonly asOne: ReadAsOne = (group, placed) => {
		const resolver = (this.resolver ??= new OdfStyleResolver(this.context.sheet))
		const scope = group.document === this.plan.stylesDocument ? "styles" : "content"

		return drawsAsOne(
			shapeReader(group),
			group.node,
			attributes => resolver.resolve("graphic", attributes.get("draw:style-name"), scope).properties("graphic").attributes,
			!placed && inParagraph(group)
		)
	}

	// How many drawings the page-anchored frames before a unit are.
	private anchoredBefore(unit: Unit): number {
		return this.anchorsBefore(unit).reduce((sum, anchor) => sum + anchor.count, 0)
	}

	// Where the page-anchored frames before a unit start: what is inserted before its first paragraph goes there, the
	// frames staying next to the paragraph they show in.
	private anchorStart(unit: Unit): number {
		return this.anchorsBefore(unit)[0]?.unit.origin.start ?? unit.origin.start
	}

	// The edited drawings page-anchored frames show: as the source has them (`kept`), or written anew (`markup`).
	private readonly pageAnchors = new Map<number, { readonly kept: boolean; readonly page: string; markup: string }>()
	// Page-anchored frames of rewritten units the edit changed or removed, by unit: the edited drawings in their place.
	private readonly changedAnchors = new Map<number, readonly number[]>()
	// Translated tables whose first paragraph shows the page-anchored frames before them.
	private readonly anchoredTables = new Set<number>()

	// Which drawings of a region's edited blocks the page-anchored frames before its units show: those its paragraph
	// (the first after the frames) begins with, in the frames' order, each found by its look, or by its id where the
	// edit changed it. A frame whose drawing went elsewhere, or is no longer placed on the page, goes; the drawing is
	// written where it is.
	private placeAnchors(units: readonly Unit[], tBlocks: readonly number[], eBlocks: readonly number[]): void {
		const { tBody, eBody, tRels, eRels } = this.doc
		const translation = this.plan.translation
		let pairs: readonly number[] | undefined
		let from = 0

		for (const unit of units) {
			const at = from
			const anchors = this.anchorsBefore(unit)

			from += unit.origin.count

			if (anchors.length === 0) continue

			const sources = leadingDrawings(tBody, tBlocks[at] ?? -1)

			// A frame that translates to nothing (a picture the package lacks): not paired, all stay as they are.
			if (sources.length < this.anchoredBefore(unit)) {
				for (const source of sources)
					this.context.atoms.add(drawingKey(tBody, source, tRels, translation), { bytes: "", used: false })

				continue
			}

			if (tBody.localName(tBlocks[at] ?? -1) === "tbl") this.anchoredTables.add(tBlocks[at] ?? -1)

			pairs ??= this.pairBlocks(tBlocks, eBlocks).pairs

			const drawings = leadingDrawings(eBody, eBlocks[pairs[at] ?? -1] ?? -1)
			let next = 0
			let first = 0

			for (const anchor of anchors) {
				const own = sources.slice(first, first + anchor.count)
				const shown: { readonly drawing: number; readonly source: number }[] = []
				let same = true

				first += anchor.count

				for (const source of own) {
					const drawing = drawings[next]

					if (drawing === undefined) continue

					const unchanged = drawingKey(tBody, source, tRels, translation) === drawingKey(eBody, drawing, eRels, translation)

					if (!unchanged && (!placedOnPage(eBody, drawing) || drawingId(tBody, source) !== drawingId(eBody, drawing))) continue

					same &&= unchanged
					next++
					shown.push({ drawing, source })
				}

				const kept = same && shown.length === own.length
				const tree = this.plan.tree(anchor.unit)
				const page = attributeNamed(tree, tree.node, "text:anchor-page-number") ?? ""

				for (const { drawing } of shown) this.pageAnchors.set(drawing, { kept, page, markup: "" })

				if (kept) continue

				this.changedAnchors.set(
					anchor.unit.index,
					shown.map(({ drawing }) => drawing)
				)

				// A text box the edit wrote into keeps its frame.
				for (const { source } of shown) {
					if (anchor.count === 1 && elementName(tree.document, tree.namespaces, tree.node) === "draw:frame") {
						const atom = { bytes: decodeUtf8(tree.document.raw(tree.node)), used: false }

						this.learnSource(this.context.atoms, atom, tBody, source, { element: tree, link: undefined })
						this.addText(this.context.atoms, tBody, source, tree, atom)
					}
				}
			}
		}
	}

	// A page-anchored frame as the edit has it, its region being written: undefined where it stays as it is.
	private changedAnchor(anchor: Unit): Replacement | undefined {
		const drawings = this.changedAnchors.get(anchor.index)

		return drawings === undefined
			? undefined
			: {
					start: anchor.origin.start,
					end: anchor.origin.end,
					text: drawings.map(drawing => this.pageAnchors.get(drawing)?.markup ?? "").join("")
				}
	}

	// Source paragraphs a written paragraph with the same properties takes the start tag of, and link start tags.
	private learnParagraphs(unit: Unit, tree: UnitTree): void {
		const doc = this.doc
		const emitters = tree.emitters

		if (emitters !== undefined) {
			emitters.forEach((emitter, k) => {
				const block = doc.tBlocks[unit.origin.first + k]

				if (block === undefined || doc.tBody.localName(block) !== "p") return
				// A paragraph a deletion across paragraph marks began is one element with the one before: the
				// element's style is the first's, never this one's.
				if (k > 0 && emitters[k - 1] === emitter) return

				const source = paragraphSource(
					tree,
					emitter,
					doc.tBody,
					block,
					this.context.chains,
					this.tableSpacing?.shift(doc.tBody, block)
				)

				if (source === undefined) return

				// Its start tag breaks the page, or its page break is the block before's: no other paragraph takes it, though its
				// borders and tab stops are looked up as any (OdfEmitter.sources).
				if (this.breaksPage(source.styleName) || breaksPageBefore(doc.tBody, block)) {
					this.context.paragraphSources.set(`\u0000${String(block)}`, source)

					return
				}

				// A plain paragraph's start tag reads the same in a list too (the list adds the indents).
				this.context.paragraphSources.set(`${source.pPr}|${source.mark}|${sourcePlace(source)}`, source)

				if (
					!source.listed &&
					!source.pPr.includes("<ind") &&
					!this.context.paragraphSources.has(`${source.pPr}|${source.mark}|listed`)
				) {
					this.context.paragraphSources.set(`${source.pPr}|${source.mark}|listed`, source)
				}
			})
		}

		const stack = tree.node < 0 ? [] : [tree.node]

		for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
			for (let child = tree.document.firstChildElement(node); child >= 0; child = tree.document.nextSiblingElement(child)) {
				const name = elementName(tree.document, tree.namespaces, child)

				if (name === "text:span") {
					const spanStyle = attributeNamed(tree, child, "text:style-name")

					if (spanStyle !== undefined) this.emitter.spanNames.add(spanStyle)
				}

				if (name === "text:a") {
					const href = [...tree.document.attributes(child)].find(
						attribute => canonicalAttribute(tree.namespaces, child, attribute.name) === "xlink:href"
					)

					if (href !== undefined && !this.context.links.has(href.value)) {
						const open = decodeUtf8(
							tree.document.raw(child).subarray(0, tree.document.openEnd(child) - tree.document.start(child))
						)
						// An empty link's tag is self-closed; the link written anew wraps its text.
						const tag = tree.document.isSelfClosing(child) ? open.replace(/\s*\/>$/u, ">") : open

						this.context.links.set(href.value, tag)

						// A link within the document by the anchor its translation names ("#Heading|outline" as "#Heading").
						if (href.value.startsWith("#")) {
							const anchor = `#${decodeAnchor(href.value.slice(1))}`

							if (!this.context.links.has(anchor)) this.context.links.set(anchor, tag)
						}
					}
				}

				if (!name.startsWith("draw:") && !ATOMS.has(name)) stack.push(child)
			}
		}
	}

	private inBodyLevel(document: XmlDocument, sectPr: number): boolean {
		return document.localName(document.parent(sectPr)) === "body"
	}

	// A paragraph written anew in place of `node` that started a page style keeps starting it (its style's master
	// page, Part 3 §19.501).
	private keepMaster(tree: UnitTree, node: number, block: number): void {
		if (this.doc.masters.has(block)) return

		const name = attributeNamed(tree, node, "text:style-name")

		if (name !== undefined) this.keepStart("paragraph", name, block)
	}

	// `block` starts the page style a source paragraph's or table's own style names, its page numbers with it.
	private keepStart(family: "paragraph" | "table", name: string, block: number): void {
		const master = this.styleMaster(family, name)
		const number = this.stylePageNumber(family, name)

		if (master === "") return

		// Paired by place alone: a block that starts no page starts no page style.
		if (!this.startsPageStyle(block)) {
			this.doc.masters.set(block, "")

			return
		}

		this.doc.masters.set(block, this.masterNow(block, master))

		if (number !== undefined) this.doc.pageNumbers.set(block, number)
	}

	// Whether a source table's style starts a page style, or breaks the page before it.
	private startsPage(tree: UnitTree, table: number): boolean {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const resolved = this.resolver.resolve("table", attributeNamed(tree, table, "table:style-name"), "content")

		return (
			resolved.properties("table").attributes.get("fo:break-before") === "page" ||
			resolved.chain.some(style => (style.attributes.get("style:master-page-name") ?? "") !== "")
		)
	}

	// Edited paragraphs that only end a section, added by the translation (BodyFlow.closeSection): no source block, each
	// with whether the source block before it asks for the page break of the block after it.
	private readonly carriers = new Map<number, boolean>()
	// The translated blocks (by index) those are.
	private readonly sourceCarriers = new Set<number>()

	// Those the translation adds no more, no block of a section standing before them now: each a paragraph of its own, by the
	// unit it goes before.
	private readonly emptied = new Map<number, number>()

	// Whether a paragraph that only ends a section is one the translation adds again, between a table and the next section:
	// written, it would be an empty paragraph more.
	private readAgain(block: number): boolean {
		const { eBody, eBlocks } = this.doc
		const at = this.doc.eIndex(block)

		return this.carriers.has(block) && eBody.localName(eBlocks[at - 1] ?? -1) === "tbl" && at + 1 < eBlocks.length
	}

	// The match of the translation's blocks and the edit's, a unit that can only be kept, with others put past it, taken for
	// the one that stayed.
	private aroundLocked(tKeys: readonly string[], eKeys: readonly string[], match: Int32Array): Int32Array {
		if (this.mode.prove) return match

		// By place, those before and after it matched on their own.
		const stays: { readonly t: number; readonly e: number }[] = []
		let places: Map<string, number> | undefined

		for (const unit of this.plan.units) {
			const { first, count } = unit.origin

			if (count !== 1 || (match[first] ?? -1) >= 0) continue

			places ??= new Map(eKeys.map((key, k) => [key, k]))

			const e = places.get(tKeys[first] ?? "") ?? -1

			if (e <= (stays.at(-1)?.e ?? -1) || this.plan.tree(unit).opaque === undefined) continue

			stays.push({ t: first, e })
		}

		if (stays.length === 0) return match

		const out = new Int32Array(tKeys.length).fill(-1)
		let from = { t: 0, e: 0 }

		for (const { t, e } of [...stays, { t: tKeys.length, e: eKeys.length }]) {
			matchBlocks(tKeys.slice(from.t, t), eKeys.slice(from.e, e)).forEach((at, k) => {
				if (at >= 0) out[from.t + k] = from.e + at
			})

			if (t < tKeys.length) out[t] = e

			from = { t: t + 1, e: e + 1 }
		}

		return out
	}

	// Has a carrier of the translation match the edit's whatever became of the section it ends: by a key for both.
	private keyCarriers(tKeys: string[], eKeys: string[]): void {
		const { tBody, tBlocks, eBody, eBlocks } = this.doc
		const known = new Set<string>()

		for (const section of this.sourceSections) {
			const paragraph = tBody.parent(tBody.parent(section))
			const at = this.doc.tIndex(paragraph)
			const key = tKeys[at]

			if (key === undefined || !sectionCarrier(tBody, paragraph) || tBody.localName(tBlocks[at - 1] ?? -1) !== "tbl") continue

			known.add(key)
			tKeys[at] = "carrier"
		}

		if (known.size === 0) return

		for (const section of this.editedSections ?? []) {
			const paragraph = eBody.parent(eBody.parent(section))
			const at = this.doc.eIndex(paragraph)
			const key = eKeys[at]

			if (key === undefined || !sectionCarrier(eBody, paragraph)) continue
			// (The table before it may have gone.)
			if (eBody.localName(eBlocks[at - 1] ?? -1) === "tbl" || known.has(key)) eKeys[at] = "carrier"
		}
	}

	private findCarriers(match: Int32Array | number[]): void {
		const { tBody, eBlocks } = this.doc

		for (const section of this.sourceSections) {
			const paragraph = tBody.parent(tBody.parent(section))

			// Any other paragraph names its style.
			if (sectionCarrier(tBody, paragraph)) this.sourceCarriers.add(this.doc.tIndex(paragraph))
		}

		for (const at of this.sourceCarriers) {
			const e = eBlocks[match[at] ?? -1]

			if (at < 0 || e === undefined) continue

			this.carriers.set(e, this.asksBreak(at - 1))

			const unit = this.unitOf(at)

			// (An empty paragraph of the source's own is written as any.)
			if (unit?.origin.first === at && this.sourceElements(unit)?.[0] === undefined && !this.readAgain(e))
				this.emptied.set(unit.index, e)
		}
	}

	// Whether a block of the translation asks for a page break after it (`before`: as the source has its styles).
	private asksBreak(index: number, before = false): boolean {
		const source = this.sourceStyle(index)

		return source !== undefined && this.breakOf(source.family, source.name, "fo:break-after", before)
	}

	// Whether the style of a block of the translation starts a page where the edited `block` is it: by the page style it
	// names, but at the document's or a section's start, where that breaks no page, or by a page break before it, which a common style
	// the edit took away gives no more.
	private startsOwnPage(index: number, block: number, source = this.sourceStyle(index)): boolean {
		if (source === undefined) return false

		const { family, name } = source
		const at = this.doc.eIndex(block)

		// Another block may start the page style in its place now.
		const { masters, unstarted, tBlocks } = this.doc
		const master = masters.get(block) ?? (unstarted.has(tBlocks[index] ?? -1) ? "" : this.styleMaster(family, name))

		if (master !== "" && at !== 0 && !this.startsSectionPage(at)) return true
		if (family === "table")
			// Its first cell's paragraph may, where nothing before it asked for one and it names no page style.
			return (
				this.breakOf(family, name, "fo:break-before") ||
				(this.styleMaster(family, name) === "" &&
					breaksPageBefore(this.doc.tBody, this.doc.tBlocks[index] ?? -1) &&
					!this.asksBreak(this.sourceCarriers.has(index - 1) ? index - 2 : index - 1, true))
			)
		if (!this.breakOf(family, name, "fo:break-before")) return false

		const own = name === undefined ? undefined : this.plan.sheet.style("paragraph", name, "content")
		const style = styleOf(this.doc.eBody, block)

		return (
			(own?.automatic === true && own.properties.get("paragraph")?.attributes.has("fo:break-before") === true) ||
			this.styleBreaks(style) === true
		)
	}

	// Whether the paragraph style an edited block names (WordprocessingML's) breaks the page before it; undefined where it
	// says neither.
	private styleBreaks(style: string): boolean | undefined {
		const starts = this.context.chains.paragraph(style === "" ? undefined : style).pPr.get("pageBreakBefore")

		return starts === undefined ? undefined : !starts.attributes.has("val")
	}

	// The unit of each block of the translation, by index.
	private blockUnits: Int32Array | undefined

	private unitOf(index: number): Unit | undefined {
		if (this.blockUnits === undefined) {
			this.blockUnits = new Int32Array(this.doc.tBlocks.length).fill(-1)

			for (const [at, { origin }] of this.plan.units.entries()) this.blockUnits.fill(at, origin.first, origin.first + origin.count)
		}

		return this.plan.units[this.blockUnits[index] ?? -1]
	}

	// The elements of units a section's carrier is among the blocks of, by unit.
	private readonly carrying = new Map<number, readonly (number | undefined)[] | undefined>()

	// The source element of each of a unit's translated blocks (undefined: a section's carrier has none); undefined where they
	// do not pair.
	private sourceElements(unit: Unit): readonly (number | undefined)[] | undefined {
		const { emitters, elements } = this.plan.tree(unit)

		if (emitters !== undefined) return emitters
		if (this.carrying.has(unit.index)) return this.carrying.get(unit.index)

		const { first, count } = unit.origin
		const { carriers } = this.plan.translation
		let at = 0
		const paired = Array.from({ length: count }, (_unused, k) => (carriers?.has(first + k) === true ? undefined : elements[at++]))
		const found = at === elements.length ? paired : undefined

		this.carrying.set(unit.index, found)

		return found
	}

	private sourceStyle(index: number): { readonly family: "paragraph" | "table"; readonly name: string | undefined } | undefined {
		const unit = this.unitOf(index)
		const tree = unit === undefined ? undefined : this.plan.tree(unit)
		const node = unit === undefined ? undefined : this.sourceElements(unit)?.[index - unit.origin.first]

		if (tree === undefined || node === undefined) return undefined

		return elementName(tree.document, tree.namespaces, node) === "table:table"
			? { family: "table", name: attributeNamed(tree, node, "table:style-name") }
			: { family: "paragraph", name: attributeNamed(tree, node, "text:style-name") }
	}

	// Whether a paragraph or table of the edited body shows a page style starting at it: at the document's start, after a section
	// break (but for an ODF text:section's, which starts no page), or by the page break it (a table's first paragraph) has.
	private startsPageStyle(block: number): boolean {
		const index = this.doc.eIndex(block)

		if (index <= 0) return index === 0

		return breaksPageBefore(this.doc.eBody, block) || this.startsSectionPage(index)
	}

	// Whether an edited block comes first in a section that goes on on the page before it (an ODF text:section, or the text
	// after one): a page style it names is that section's, on a page of its own.
	private goesOnPage(index: number): boolean {
		return index > 0 && sectionEnd(this.doc.eBody, this.doc.eBlocks[index - 1] ?? -1) >= 0 && !this.startsSectionPage(index)
	}

	// Whether an edited block comes first after a section break that starts a page.
	private startsSectionPage(index: number): boolean {
		const { eBody, eBlocks, eSection } = this.doc

		if (sectionEnd(eBody, eBlocks[index - 1] ?? -1) < 0) return false

		for (let k = index; k < eBlocks.length; k++) {
			const section = sectionEnd(eBody, eBlocks[k] ?? -1)

			if (section >= 0) return !startsContinuous(eBody, section)
		}

		return !startsContinuous(eBody, eSection)
	}

	// Whether a paragraph style breaks the page or starts a page style: what its translation says of that depends
	// on where the paragraph stands (the document's first paragraph has no break), so its start tag is no other's.
	private breaksPage(name: string | undefined): boolean {
		if (name === undefined) return false

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const resolved = this.resolver.resolve("paragraph", name, "content")
		const paragraph = resolved.properties("paragraph").attributes
		const before = paragraph.get("fo:break-before") ?? "auto"
		const after = paragraph.get("fo:break-after") ?? "auto"

		return (
			before !== "auto" ||
			after !== "auto" ||
			resolved.chain.some(style => (style.attributes.get("style:master-page-name") ?? "") !== "")
		)
	}

	// Edited paragraphs whose page break the block before them no longer gives.
	private readonly detached = new Set<number>()
	// Whether the source's styles set a right-to-left direction anywhere.
	private rightToLeft: boolean | undefined

	// Whether an edited paragraph starts a page by the style of its drop cap's letters alone, the text naming another.
	private capStarts(paragraph: number): boolean {
		const { eBody } = this.doc
		const cap = capBefore(eBody, paragraph)

		return (
			cap >= 0 &&
			childNamed(eBody, childNamed(eBody, cap, "pPr"), "pageBreakBefore") < 0 &&
			this.styleBreaks(styleOf(eBody, cap)) === true &&
			this.styleBreaks(styleOf(eBody, paragraph)) !== true
		)
	}

	// EmitContext.pageBreaks.
	private pageBreaks(
		paragraph: number,
		last: number,
		style: string | undefined,
		source: string | undefined,
		made: boolean
	): ReadonlyMap<string, string> | undefined {
		const out = new Map<string, string>()
		const automatic = source === undefined ? undefined : this.plan.sheet.style("paragraph", source, "content")
		const own =
			automatic?.automatic === true
				? oneBreak(automatic.properties.get("paragraph")?.attributes ?? new Map()).get("fo:break-after")
				: undefined

		// In the place of one after it, which the next block says itself then.
		if (this.detached.has(paragraph) || this.losesBreak(paragraph, () => source ?? style) || this.capStarts(paragraph))
			return new Map([["fo:break-before", "page"]])

		// One the block before gives, or the page style it names, is not its own to state, which would leave none after it.
		if (made && (this.givenBreak(paragraph) || this.breaksByMaster(paragraph, source))) out.set("fo:break-before", "auto")

		const asks = own === undefined ? this.breakOf("paragraph", style, "fo:break-after") : own === "page"
		// Gate 1 writes each as the source has it, which may take back one its common style asks for.
		const after = this.mode.prove
			? made && asks && !this.asksBreak(this.doc.eIndex(last))
				? "auto"
				: undefined
			: this.breakAfter(last, asks)

		if (after !== undefined) out.set("fo:break-after", after)

		return out.size === 0 ? undefined : out
	}

	// Edited blocks whose page break the block before them no longer gives: each that states its own in the place of one
	// after it leaves the next to do so too (oneBreak).
	private readonly standing = new Set<number>()
	// Those it does give, by the translated block each is (-1: worked out for the edit), and the blocks that then ask for
	// one after them, whether the source's style of each has to be told to.
	private readonly given = new Map<number, number>()
	private readonly giving = new Map<number, boolean>()

	private findStanding(match: Int32Array | number[], kept: ReadonlyMap<number, { from: number; to: number }>): void {
		const { tBody, eBody, tBlocks, eBlocks, masters } = this.doc
		// The translated block each edited one is, or is in the place of.
		const sources = new Int32Array(eBlocks.length).fill(-1)
		let last = { t: -1, e: -1 }
		const pair = (t: number, e: number, between = true): void => {
			const [tFrom, eFrom] = [last.t + 1, last.e + 1]

			// Changed ones with some added or removed among them: by their text.
			if (between && t - tFrom !== e - eFrom && t > tFrom && e > eFrom)
				matchBlocks(blockTexts(tBody, tBlocks.slice(tFrom, t)), blockTexts(eBody, eBlocks.slice(eFrom, e))).forEach((at, k) => {
					if (at >= 0) pair(tFrom + k, eFrom + at, false)
				})

			if (t - last.t === e - last.e) {
				for (let k = 1; k <= e - last.e; k++) if (last.e + k < sources.length) sources[last.e + k] = last.t + k
			} else if (e < sources.length) sources[e] = t

			last = { t, e }
		}

		for (let t = 0; t < tBlocks.length; t++) if ((match[t] ?? -1) >= 0) pair(t, match[t] ?? -1)

		pair(tBlocks.length, eBlocks.length)

		const anew = new Uint8Array(eBlocks.length)
		// A write after one that read back otherwise: every block written anew states its own, and those kept as they are stay
		// so.
		const again = this.mode.plainLists || this.mode.forced.size > 0

		if (again) {
			anew.fill(1)

			for (const { from, to } of kept.values()) anew.fill(0, from, to)
		}

		// Whether the block before gives no break any more.
		let open = false

		eBlocks.forEach((block, index) => {
			if (this.carriers.has(block)) return

			const source = sources[index] ?? -1
			const t = tBlocks[source] ?? -1
			const before = eBlocks[index - 1] ?? -1

			if (source >= 0 && !masters.has(block) && this.goesOnPage(index) && this.masterNamed(source) !== "" && !this.onlyKept(source))
				masters.set(block, "")

			const giveable = !again || anew[index] === 0
			let standing = false

			if (breaksPageBefore(eBody, block)) {
				const moved = source < 0 || (index === 0 ? source !== 0 : sources[index - 1] !== source - 1)
				const beside = before >= 0 && !this.carriers.has(before)

				if (open || moved || anew[index] === 1 || !breaksPageBefore(tBody, t)) {
					if (source < 0 || !this.startsOwnPage(source, block)) {
						if (
							giveable &&
							beside &&
							!this.startsSectionPage(index) &&
							this.givesBreak(before, sources[index - 1] ?? -1, source) &&
							// A new or changed one states its own, unless it asks for one after it.
							(match[source] === index ||
								(source < 0 ? breaksPageBefore(eBody, eBlocks[index + 1] ?? -1) : this.asksBreak(source)))
						) {
							this.given.set(block, -1)
							this.giving.set(before, !this.asksBreak(sources[index - 1] ?? -1))
						} else standing = true
					}
				} else if (giveable && beside && !this.startsSectionPage(index)) {
					this.given.set(block, source)
					this.giving.set(before, false)
				}
			}

			if (standing) this.standing.add(block)

			open =
				standing ||
				(source >= 0 &&
					(styleOf(tBody, t) !== styleOf(eBody, block) ||
						this.losesBreak(block, () => this.sourceStyle(source)?.name) ||
						(this.unbroken.size > 0 && this.asksBreak(source, true) && !this.asksBreak(source))))
		})
	}

	// Whether the page break an edited block shows is the block's before it (as the source has it, where Gate 1 writes it).
	private givenBreak(block: number): boolean {
		const source = this.mode.prove && breaksPageBefore(this.doc.eBody, block) ? this.doc.eIndex(block) : this.given.get(block)

		return source !== undefined && (source < 0 ? !this.mode.prove : !this.startsOwnPage(source, block))
	}

	// Whether an edited paragraph shows the page break the page style it names gives it, its source's `style` or the edit's
	// (EditedDocument.masters), going on with that of the pages before it (another is a section of its own), and no
	// paragraph style asks for one.
	private breaksByMaster(paragraph: number, style: string | undefined): boolean {
		const { eBody, masters } = this.doc
		const index = this.doc.eIndex(paragraph)
		const master = masters.get(paragraph) ?? (style === undefined ? "" : this.styleMaster("paragraph", style))

		return (
			index > 0 &&
			master !== "" &&
			breaksPageBefore(eBody, paragraph) &&
			!this.startsSectionPage(index) &&
			(style === undefined || !this.breakOf("paragraph", style, "fo:break-before")) &&
			this.styleBreaks(styleOf(eBody, paragraph)) !== true
		)
	}

	// Whether an edited block can ask for the page break of the one after it: it does as the source's block `source`, or it
	// is a paragraph that starts no page itself and is written anew, or before one (the source's `next`) that asks for one
	// too, which could not state its own without leaving the next to do so.
	private givesBreak(block: number, source: number, next: number): boolean {
		const { tBody, eBody, tBlocks, masters } = this.doc
		const t = tBlocks[source] ?? -1

		if (this.standing.has(block) || masters.has(block) || this.losesBreak(block, () => this.sourceStyle(source)?.name)) return false
		if (
			t >= 0 &&
			tBody.localName(t) === eBody.localName(block) &&
			styleOf(tBody, t) === styleOf(eBody, block) &&
			(this.asksBreak(source) || next < 0 || !this.asksBreak(next))
		)
			return this.asksBreak(source)
		if (eBody.localName(block) !== "p" || (t >= 0 && this.masterNamed(source) !== "")) return false

		return this.styleBreaks(styleOf(eBody, block)) !== true && (!breaksPageBefore(eBody, block) || this.givenBreak(block))
	}

	// Whether an edited paragraph's source style (`name`) itself asks for a page break after it, in the place of the one before
	// it that the edit gave its common style.
	private losesBreak(paragraph: number, name: () => string | undefined): boolean {
		const { eBody, restarted } = this.doc

		if (restarted.size === 0 || eBody.localName(paragraph) !== "p") return false

		const own = this.plan.sheet.style("paragraph", name() ?? "", "content")
		const attributes = own?.automatic === true ? oneBreak(own.properties.get("paragraph")?.attributes ?? new Map()) : undefined

		return (
			attributes?.has("fo:break-after") === true &&
			restarted.has(styleOf(eBody, paragraph) || (this.context.chains.defaultParagraphStyle ?? "")) &&
			childNamed(eBody, childNamed(eBody, paragraph, "pPr"), "pageBreakBefore") < 0
		)
	}

	// Whether a source style breaks the page there (`before`: did, whatever the edit made of it).
	private breakOf(
		family: "paragraph" | "table",
		style: string | undefined,
		name: "fo:break-before" | "fo:break-after",
		before = false
	): boolean {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const resolved = this.resolver.resolve(
			family,
			style ?? (family === "paragraph" ? this.plan.mapper.defaultParagraphStyle : undefined),
			"content"
		)

		if (resolved.properties(family).attributes.get(name) !== "page") return false
		if (before || family === "table" || name === "fo:break-before" || this.unbroken.size === 0) return true

		const states = resolved.chain.findLast(
			item => item.properties.get(family)?.attributes.has(name) === true || this.unbroken.has(item.name)
		)

		return states === undefined || states.automatic || !this.unbroken.has(states.name)
	}

	// What a block of the edited body has to say of the page break after it (fo:break-after) for the block after it to show as
	// it does, its style asking for one or not: none where the body goes on on the same page, one where a block behind a
	// section's carrier had it from the source block before (nothing else says it, that block being locked).
	private breakAfter(block: number, asks: boolean): "auto" | "page" | undefined {
		const index = this.mode.prove ? -1 : this.doc.eIndex(block)

		if (index < 0) return undefined

		let at = index + 1
		let given = false

		for (let carried; (carried = this.carriers.get(this.doc.eBlocks[at] ?? -1)) !== undefined; at++) {
			if (this.emptied.size > 0 && [...this.emptied.values()].includes(this.doc.eBlocks[at] ?? -1)) break

			given ||= carried
		}

		const next = this.doc.eBlocks[at]

		if (next === undefined) return undefined
		// Where the save did not read back with it, not one before a carrier either: the section after that starts a page itself.
		if (asks)
			return this.startsPageStyle(next) && !(this.mode.plainLists && at > index + 1 && this.startsSectionPage(at))
				? undefined
				: "auto"

		return (given && breaksPageBefore(this.doc.eBody, next)) || (this.giving.has(block) && this.givenBreak(next)) ? "page" : undefined
	}

	// What a source block's own style has to say of page breaks where it is kept as the edited block `e`: none after it
	// where the edit goes on, one before it where the break it shows was the block before's. `apart`: whether another
	// block may stand before it now.
	private ownBreaks(tree: UnitTree, node: number, t: number, e: number, apart = this.apart(t, e)): Map<string, string> {
		const out = new Map<string, string>()
		const { tBody, eBody } = this.doc
		const table = tBody.localName(t) === "tbl"
		const family = table ? "table" : "paragraph"
		const name = attributeNamed(tree, node, table ? "table:style-name" : "text:style-name")

		if (this.mode.prove || this.doc.eIndex(e) < 0) return out
		if (this.losesBreak(e, () => name)) return out.set("fo:break-before", "page")

		const after = this.breakAfter(e, this.breakOf(family, name, "fo:break-after"))

		// One before it takes the place of one after it, which the next block says itself then.
		if (
			(apart || this.standing.has(e) || !breaksPageBefore(tBody, t)) &&
			breaksPageBefore(eBody, e) &&
			!this.givenBreak(e) &&
			!this.startsOwnPage(this.doc.tIndex(t), e, { family, name })
		)
			out.set("fo:break-before", "page")
		else if (after !== undefined) out.set("fo:break-after", after)

		return out
	}

	// Whether the block before an edited one is not the source's, or was taken for it and read back as another.
	private apart(t: number, e: number): boolean {
		if (this.mode.plainLists || this.mode.forced.size > 0) return true

		const { tBody, tBlocks, eBody, eBlocks } = this.doc
		const before = tBlocks[this.doc.tIndex(t) - 1]
		const after = eBlocks[this.doc.eIndex(e) - 1]

		return before === undefined || after === undefined || !sameBlock(tBody, before, eBody, after)
	}

	// The start tags a kept unit's first and last blocks need for the blocks now beside them (ownBreaks). `match`: the edited
	// block each translated one is; `keptTo`: where the kept unit before it ends.
	private edgeBreaks(
		unit: Unit,
		from: number,
		match: Int32Array | number[],
		keptTo: { readonly t: number; readonly e: number }
	): Replacement[] {
		const { tBody, tBlocks, eBlocks } = this.doc
		const { first, count } = unit.origin
		const last = first + count - 1
		const next = tBlocks[last + 1]
		// As many blocks between it and the kept unit before as there were: those are taken for the ones they were.
		const apart = first - keptTo.t !== from - keptTo.e && breaksPageBefore(tBody, tBlocks[first] ?? -1)
		const standing: number[] = []

		for (let k = 0; k < count; k++) if (this.standing.has(eBlocks[from + k] ?? -1)) standing.push(k)

		// Only a block the source has no block after, or one starting a page, can have asked for that page; before a
		// section's carrier, any may have to ask for it now.
		const moved =
			match[last + 1] !== from + count &&
			from + count < eBlocks.length &&
			(next === undefined ||
				breaksPageBefore(tBody, next) ||
				this.giving.get(eBlocks[from + count - 1] ?? -1) === true ||
				sectionEnd(tBody, tBlocks[last] ?? -1) >= 0 ||
				this.sourceCarriers.has(last + 1) ||
				this.carriers.get(eBlocks[from + count] ?? -1) === true)
		// A carrier written as a paragraph of its own would take the break (breakAfter).
		const shed = this.mode.plainLists && this.carriers.has(eBlocks[from + count] ?? -1) && this.asksBreak(last)

		if (!apart && !moved && !shed && standing.length === 0) return []

		const tree = this.plan.tree(unit)
		const out: Replacement[] = []

		let end = count - 1

		while (end > 0 && this.carriers.has(eBlocks[from + end] ?? -1)) end--

		for (const k of new Set([...(apart ? [0] : []), ...standing, ...(moved || shed ? [end] : [])])) {
			const node = this.sourceElements(unit)?.[k] ?? (k === end ? lastBlock(tree) : undefined)
			const t = tBlocks[first + k]
			const e = eBlocks[from + k]

			if (node === undefined || t === undefined || e === undefined) continue

			const patch = this.breakPatch(tree, node, t, e, apart && k === 0)

			if (patch !== undefined) out.push(patch)
		}

		return out
	}

	// The start tag of a source block kept as the edited block `e`, its style saying what its page breaks now are; undefined
	// where it says so.
	private breakPatch(tree: UnitTree, node: number, t: number, e: number, apart?: boolean): Replacement | undefined {
		if (this.doc.tBody.localName(t) === "tbl") return this.fixedTable(tree, node, t, e, undefined, apart)

		const breaks = this.ownBreaks(tree, node, t, e, apart)

		return breaks.size === 0 ? undefined : this.restyledStart(tree, node, undefined, breaks)
	}

	// A region without the deletions recorded between paragraphs (a text:change of its own) that the edit took out: nothing
	// marks them then, and their records go (replacedChanges).
	private writeRegion(region: Region): void {
		const { tBody, tBlocks, eBody, eBlocks } = this.doc
		const gone = region.units.filter(unit => {
			const { first, count } = unit.origin
			const tree = this.plan.tree(unit)

			return (
				count > 0 &&
				tree.node >= 0 &&
				elementName(tree.document, tree.namespaces, tree.node) === "text:change" &&
				!eBlocks.slice(region.from, region.to).some(block => sameBlock(tBody, tBlocks[first] ?? -1, eBody, block))
			)
		})

		if (gone.length === 0) {
			for (const part of this.aroundCarriers(region)) this.writeBlocks(part)

			return
		}

		const units = region.units.filter(unit => !gone.includes(unit))
		const before = this.segments.length

		if (units.length > 0 || region.to > region.from)
			this.writeBlocks({ ...region, units, at: units.length === 0 ? (gone[0]?.origin.start ?? region.at) : region.at })

		for (const unit of gone) {
			const { start, end } = unit.origin
			const holds = (span: { readonly start: number; readonly end: number }): boolean => span.start <= start && span.end >= end
			const segment = this.segments.slice(before).find(holds)
			const removed = { start, end, text: "" }

			if (segment === undefined)
				this.segment({ start, end, kind: "written", units: [unit], from: region.to, to: region.to }, [removed])
			else if (!this.content.replacements.some(item => item.segment === segment.id && holds(item)))
				this.content.replacements.push({ ...removed, segment: segment.id })
		}
	}

	// A region parted at the paragraphs the translation ends a section in after a table: of no element, they pair with none, but
	// the blocks before and after them do.
	private aroundCarriers(region: Region): readonly Region[] {
		const { units, from, to } = region
		const { eBody, eBlocks } = this.doc

		if (units.length < 2 || !units.some(isCarrier)) return [region]

		const tBlocks = units.flatMap(({ origin }) => this.doc.tBlocks.slice(origin.first, origin.first + origin.count))
		const { pairs } = this.pairBlocks(tBlocks, eBlocks.slice(from, to))
		const beside = [...(region.beside ?? []), ...units]
		const out: Region[] = []
		let own: Unit[] = []
		let past = from
		let at = 0
		const flush = (next: number, start: number): void => {
			if (own.length > 0 || next > past) out.push({ units: own, from: past, to: next, at: own[0]?.origin.start ?? start, beside })

			own = []
			past = next
		}

		for (const unit of units) {
			const e = isCarrier(unit) ? from + (pairs[at] ?? -1) : -1

			at += unit.origin.count

			// (One whose section the edit took is no block any more.)
			if (e >= past && sectionEnd(eBody, eBlocks[e] ?? -1) >= 0) {
				flush(e, unit.origin.start)
				own = [unit]
				flush(e + 1, unit.origin.start)
			} else if (!isCarrier(unit)) own.push(unit)
		}

		flush(to, units[units.length - 1]?.origin.end ?? region.at)

		return out
	}

	private writeBlocks(region: Region): void {
		const doc = this.doc
		const eBlocks = doc.eBlocks.slice(region.from, region.to)
		const tBlocks = region.units.flatMap(unit => doc.tBlocks.slice(unit.origin.first, unit.origin.first + unit.origin.count))

		this.atomsOf(region.units)

		// What the editor shows approximated is written no more of than its start tags: blocks the edit left, where some of the
		// region name another page style or end no section now.
		const approximated: Unit[] = []
		let past = 0
		let left =
			tBlocks.length === eBlocks.length &&
			tBlocks.some((block, k) => doc.masters.has(eBlocks[k] ?? -1) || !sameBlock(doc.tBody, block, doc.eBody, eBlocks[k] ?? -1))

		for (const unit of region.units) {
			const tree = this.plan.tree(unit)
			const { count } = unit.origin

			if (tree.structuralOpaque !== undefined) throw new OdtWriteRefusal("locked", `a block holding ${tree.structuralOpaque}`)

			if (this.plan.lossy(unit) !== undefined) {
				approximated.push(unit)

				for (let k = past; k < past + count; k++) left &&= sameButBreak(doc.tBody, tBlocks[k] ?? -1, doc.eBody, eBlocks[k] ?? -1)
			}

			past += count
		}

		const refuseApproximated = (): void => {
			const [unit] = approximated

			if (unit !== undefined)
				throw new OdtWriteRefusal("locked", `a block the editor shows approximated (${this.plan.lossy(unit) ?? ""})`)
		}

		if (!left) refuseApproximated()

		this.placeAnchors(region.units, tBlocks, eBlocks)

		const firstUnit = region.units[0]
		const start = firstUnit === undefined ? region.at : this.anchorStart(firstUnit)
		const end = region.units[region.units.length - 1]?.origin.end ?? region.at

		const within = (apart: boolean): boolean => {
			const replacements =
				tBlocks.length === 0
					? undefined
					: (this.inPlace(region.units, tBlocks, eBlocks, apart) ?? this.restarted(region.units, tBlocks, eBlocks))

			if (replacements === undefined) return false
			if (approximated.some(unit => writesWhole(this.plan.tree(unit), replacements))) refuseApproximated()

			for (const unit of region.units)
				for (const anchor of this.anchorsBefore(unit)) {
					const changed = this.changedAnchor(anchor.unit)

					if (changed !== undefined) replacements.push(changed)
				}

			this.segment({ start, end, kind: "written", units: region.units, from: region.from, to: region.to }, replacements)

			return true
		}

		if (within(false)) return

		refuseApproximated()

		const parts = this.parted(region, tBlocks, eBlocks)

		if (parts !== undefined) {
			for (const part of parts) this.writeRegion(part)

			return
		}

		const opaque = region.units.map(unit => this.plan.tree(unit).opaque).find(reason => reason !== undefined)

		if (opaque !== undefined) throw new OdtWriteRefusal("locked", `a block holding ${opaque}`)

		if (region.units.some(unit => this.plan.tree(unit).structural)) {
			// A block of another kind in the place of one gone, such as a table: written beside it, in the same section.
			if (!this.mode.prove && within(true)) return

			throw new OdtWriteRefusal("structure", "changing the paragraphs of a section, an index or an anchored frame")
		}

		// Tables stay or go on their own (regionTables).
		for (const unit of region.units) {
			const tree = this.plan.tree(unit)

			if (tree.node >= 0 && elementName(tree.document, tree.namespaces, tree.node) === "text:list") this.listsGone(tree, tree.node)
		}

		this.seedLists(region)
		this.context.table = this.regionTables(region.units, tBlocks, eBlocks)
		this.writingAt = start

		// Page-anchored frames go before the paragraph they show in, the blocks before it written first.
		this.unwrapped = true

		const texts = this.textsOf(region.units, tBlocks, eBlocks)
		const { pairs } = this.pairBlocks(tBlocks, eBlocks)
		let markup = ""

		// What else holds no blocks among the frames before the region keeps its place ahead of them.
		if (firstUnit !== undefined) {
			const anchors = new Set(this.anchorsBefore(firstUnit).map(({ unit }) => unit.index))

			for (let index = Math.min(firstUnit.index, ...anchors); index < firstUnit.index; index++) {
				const { origin } = this.plan.units[index] ?? firstUnit

				if (!anchors.has(index)) markup += decodeUtf8(this.plan.contentBytes.subarray(origin.start, origin.end))
			}
		}

		let written = 0
		let at = 0
		let frames: readonly { readonly unit: Unit }[] = []
		const writeTo = (to: number): void => {
			const text = this.emitter.blocks(
				doc.eBody,
				eBlocks.slice(written, to).filter(block => !this.readAgain(block)),
				texts
			)

			for (const { unit } of frames)
				markup += this.changedAnchor(unit)?.text ?? decodeUtf8(this.plan.contentBytes.subarray(unit.origin.start, unit.origin.end))

			markup += text
			written = to
			frames = []
		}

		for (const unit of region.units) {
			const anchors = this.anchorsBefore(unit)
			const paragraph = pairs[at] ?? -1

			at += unit.origin.count

			if (anchors.length === 0 || paragraph < 0) continue
			if (paragraph > written) writeTo(paragraph)

			frames = [...frames, ...anchors]
		}

		writeTo(eBlocks.length)
		this.unwrapped = false
		this.context.table = undefined
		this.tablesTo = -1

		this.written += eBlocks.length
		this.segment(
			{ start, end, kind: "written", units: region.units, from: region.from, to: region.to },
			[{ start, end, text: markup }],
			true
		)
	}

	// A region parted around its units that can only be written in place (a text:section, a locked block), so that a change
	// beside one does not write it anew with the rest; undefined where there is nothing to part or the edited blocks of
	// such a unit cannot be told.
	private parted(region: Region, tBlocks: readonly number[], eBlocks: readonly number[]): readonly Region[] | undefined {
		const { units, from, to } = region

		if (units.length < 2 || units.some(unit => this.anchorsBefore(unit).length > 0)) return undefined

		const { pairs } = this.pairBlocks(tBlocks, eBlocks)
		const out: Region[] = []
		let beside: Unit[] = []
		let at = 0
		let past = from
		const flush = (next: number, start: number): void => {
			if (beside.length > 0 || next > past) out.push({ units: beside, from: past, to: next, at: beside[0]?.origin.start ?? start })

			beside = []
			past = next
		}

		for (const unit of units) {
			const tree = this.plan.tree(unit)
			const [first, last] = [pairs[at] ?? -1, pairs[at + unit.origin.count - 1] ?? -1]

			at += unit.origin.count

			if (!tree.structural && tree.opaque === undefined) {
				beside.push(unit)

				continue
			}
			if (first < 0 || last < 0) return undefined

			flush(from + first, unit.origin.start)
			out.push({ units: [unit], from: past, to: from + last + 1, at: unit.origin.start })
			past = from + last + 1
		}

		flush(to, units[units.length - 1]?.origin.end ?? region.at)

		return out.length > 1 ? out : undefined
	}

	private names: ReadonlyMap<number, string> | undefined

	// The source's text:id of the note each reference in the edited body is the first of, given once (the notes of a
	// repeated row's copies have the same).
	private noteNames(): ReadonlyMap<number, string> {
		if (this.names !== undefined) return this.names

		const names = new Map<number, string>()
		const ids = new Map(this.plan.translation.noteIds)
		const given = new Set<string>()
		const document = this.doc.eBody

		for (let node = 0; node < document.count && ids.size > 0; node++) {
			const local = document.localName(node)

			if (local !== "footnoteReference" && local !== "endnoteReference") continue

			const key = `${local === "footnoteReference" ? "footnote" : "endnote"}:${document.attribute(node, "w:id") ?? ""}`
			const name = ids.get(key)

			if (name === undefined || given.has(name)) continue

			names.set(node, name)
			given.add(name)
			ids.delete(key)
		}

		this.names = names

		return names
	}

	private entries: ReadonlySet<number> | undefined

	// The edited body's paragraphs in tables of contents, those of its cells and text boxes too.
	private indexEntries(): ReadonlySet<number> {
		if (this.entries !== undefined) return this.entries

		const document = this.doc.eBody
		const entries = new Set<number>()
		const add = (blocks: readonly number[]): void => {
			for (const [from, to] of tocSpans(document, blocks)) for (const block of blocks.slice(from, to + 1)) entries.add(block)
		}

		add(this.doc.eBlocks)

		for (let node = 0; node < document.count; node++) {
			const local = document.localName(node)

			if (local !== "tc" && local !== "txbxContent") continue

			const blocks: number[] = []

			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) blocks.push(child)

			add(blocks)
		}

		this.entries = entries

		return entries
	}

	// The border line on a side of the region's paragraphs that reads as `reading`, else of those of the units beside it, else
	// of those in the tables among them.
	private paragraphLine(region: Region, side: string, reading: string): StatedLine | undefined {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const units = [...region.units, ...(region.beside ?? [])].filter(unit => unit !== undefined)

		this.released.push(...units)

		for (const inTables of [false, true])
			for (const unit of units) {
				const tree = this.plan.tree(unit)

				for (const emitter of tree.emitters ?? []) {
					const table = !/^text:[ph]$/u.test(elementName(tree.document, tree.namespaces, emitter))

					if (table !== inTables) continue

					for (const paragraph of table ? paragraphsUnder(tree, emitter) : [emitter]) {
						const { attributes } = this.resolver
							.resolve("paragraph", attributeNamed(tree, paragraph, "text:style-name"), "content")
							.properties("paragraph")
						const line = statedLine(attributes, side)

						if (line?.reading === reading) return line
					}
				}
			}

		return undefined
	}

	private readonly untranslatedStyles = new Map<string, boolean>()

	// Whether a span style says what its WordprocessingML does not (props.ts: untranslatedText).
	private untranslated(name: string, scope: StyleScope): boolean {
		const key = `${scope}\u0000${name}`
		let found = this.untranslatedStyles.get(key)

		if (found === undefined) {
			const own = this.plan.mapper.text(name, scope).own
			let lossy = false

			runProperties(this.plan.sheet, own, { lossy: reason => (lossy ||= reason === "untranslatedText") })
			found = lossy
			this.untranslatedStyles.set(key, found)
		}

		return found
	}

	// The source text of a paragraph a rewrite follows: a paragraph holding a span style that says what its
	// WordprocessingML does not is rewritten only where each of its characters' styles is known (sourceText.ts),
	// as that style is kept from the source.
	private followed(
		document: XmlDocument,
		namespaces: Namespaces,
		node: number,
		tDoc: XmlDocument,
		t: number,
		scope: StyleScope = "content"
	): SourceText | undefined {
		const text = sourceTextOf(document, namespaces, node, tDoc, t)

		if (text !== undefined && !text.styles.some(style => style === null || style?.includes(SPAN_PATH) === true)) return text

		this.refuseUntranslated(document, namespaces, node, scope)

		return text
	}

	// Refuses a rewrite of `node` that could not follow its spans when one says what its WordprocessingML does not.
	private refuseUntranslated(document: XmlDocument, namespaces: Namespaces, node: number, scope: StyleScope): void {
		const stack = [node]

		for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
			for (let child = document.firstChildElement(at); child >= 0; child = document.nextSiblingElement(child)) {
				const name = elementName(document, namespaces, child)

				if (name === "text:span" || name === "text:a") {
					const style = attributeOf(document, namespaces, child, "text:style-name")

					if (style !== undefined && this.untranslated(style, scope))
						throw new OdtWriteRefusal(
							"locked",
							"a span with text properties the editor does not show, in text the writer cannot follow"
						)
				}

				if (!name.startsWith("draw:") && !ATOMS.has(name)) stack.push(child)
			}
		}
	}

	// A paragraph's source text with the removed source paragraph after it, where the edited paragraph (`edited`)
	// ends with that one's text (Backspace at its start joined them): the characters of both keep their spans.
	private joined(
		text: SourceText | undefined,
		own: { readonly tree: UnitTree; readonly node: number },
		block: number,
		next: { readonly tree: UnitTree; readonly node: number },
		nextBlock: number,
		edited: number
	): SourceText | undefined {
		const doc = this.doc

		if (nextBlock < 0 || doc.tBody.localName(nextBlock) !== "p" || doc.tBody.localName(block) !== "p") return text

		const read = sourceTextOf(next.tree.document, next.tree.namespaces, next.node, doc.tBody, nextBlock)

		if (read === undefined || !wmlText(doc.eBody, edited).endsWith(read.text)) return text

		const after = this.followed(next.tree.document, next.tree.namespaces, next.node, doc.tBody, nextBlock)
		const first = text ?? odfText(own.tree.document, own.tree.namespaces, own.node)

		if (after === undefined || first === undefined) return text

		return { text: first.text + after.text, styles: [...first.styles, ...after.styles] }
	}

	// The source text each edited paragraph of a region takes its characters' span styles from: the source paragraph
	// it pairs with, or for one inserted, the source paragraph before it (a split's second half).
	private textsOf(
		units: readonly Unit[],
		tBlocks: readonly number[],
		eBlocks: readonly number[]
	): (node: number) => SourceText | undefined {
		const doc = this.doc
		const sources: ({ tree: UnitTree; node: number } | undefined)[] = []

		for (const unit of units) {
			if (unit.origin.count === 0) continue

			const tree = this.plan.tree(unit)

			for (let b = 0; b < unit.origin.count; b++) {
				const node = tree.emitters?.[b]

				sources.push(node === undefined ? undefined : { tree, node })
			}
		}

		const { pairs, inserted } = this.pairBlocks(tBlocks, eBlocks)
		const byBlock = new Map<number, number>()

		pairs.forEach((e, t) => {
			if (e < 0) return

			const block = eBlocks[e] ?? -1
			const source = sources[t]

			byBlock.set(block, t)

			if (source !== undefined) this.keepMaster(source.tree, source.node, block)
		})

		const fresh = new Set<number>()

		for (const [after, blocks] of inserted)
			for (const e of blocks) {
				byBlock.set(eBlocks[e] ?? -1, Math.max(0, after))
				fresh.add(eBlocks[e] ?? -1)
			}

		// Each source paragraph an edited one follows (deleted ones need none), read once.
		const texts = new Map<number, SourceText | undefined>()

		for (const t of new Set(byBlock.values())) {
			const source = sources[t]
			const block = tBlocks[t] ?? -1

			texts.set(
				t,
				source === undefined || block < 0 || doc.tBody.localName(block) !== "p"
					? undefined
					: this.followed(source.tree.document, source.tree.namespaces, source.node, doc.tBody, block)
			)
		}

		// A paragraph joined with the removed one after it: the characters of both.
		const referenced = new Set(byBlock.values())

		for (const [node, t] of byBlock) {
			const own = sources[t]
			const next = sources[t + 1]

			if (own === undefined || next === undefined || referenced.has(t + 1)) continue

			texts.set(t, this.joined(texts.get(t), own, tBlocks[t] ?? -1, next, tBlocks[t + 1] ?? -1, node))
		}

		return node => {
			const t = byBlock.get(node)
			const text = t === undefined ? undefined : texts.get(t)

			return text === undefined || !fresh.has(node) ? text : { ...text, fresh: true }
		}
	}

	// The region's source tables an edited table is written from: one unchanged as its bytes, one changed (paired by
	// likeness between unchanged ones) with its changed rows rewritten.
	private regionTables(
		units: readonly Unit[],
		tBlocks: readonly number[],
		eBlocks: readonly number[]
	): (document: XmlDocument, table: number) => string | undefined {
		const doc = this.doc
		const sources: { t: number; tree: UnitTree; node: number }[] = []
		let k = 0

		for (const unit of units) {
			if (unit.origin.count === 0) continue

			const tree = this.plan.tree(unit)

			for (let b = 0; b < unit.origin.count; b++, k++) {
				const t = tBlocks[k] ?? -1
				const node = tree.emitters?.[b]

				if (
					node !== undefined &&
					doc.tBody.localName(t) === "tbl" &&
					elementName(tree.document, tree.namespaces, node) === "table:table"
				)
					sources.push({ t, tree, node })
			}
		}

		const tables = eBlocks.filter(block => doc.eBody.localName(block) === "tbl")
		const key = (document: XmlDocument, node: number): string => `${fnv(document.raw(node))}:${document.raw(node).length}`
		const match = matchBlocks(
			sources.map(source => key(doc.tBody, source.t)),
			tables.map(table => key(doc.eBody, table))
		)
		// The source table each edited one is, and whether it is that one unchanged.
		const byTable = new Map<number, { readonly source: { t: number; tree: UnitTree; node: number }; readonly same: boolean }>()
		const endOf = ({ tree, node }: { readonly tree: UnitTree; readonly node: number }): number => tree.document.end(node) + tree.shift
		// Replacements applied to a table's own bytes.
		const applied = (source: { tree: UnitTree; node: number }, replacements: readonly Replacement[]): string => {
			const start = source.tree.document.start(source.node) + source.tree.shift
			const bytes = this.plan.contentBytes
			let out = ""
			let at = start

			for (const replacement of inOrder([...replacements])) {
				out += decodeUtf8(bytes.subarray(at, replacement.start)) + replacement.text
				at = replacement.end
			}

			return out + decodeUtf8(bytes.subarray(at, endOf(source)))
		}
		const raw = (source: { t: number; tree: UnitTree; node: number }, table: number): string => {
			const fixed = this.fixedTable(source.tree, source.node, source.t, table)
			const lists = this.keptTableLists(doc.tBody, source.t, table, source.tree, source.node)

			const nested = this.nestedTables(source.tree, source.node, source.t)

			return applied(source, [...(fixed === undefined ? [] : [fixed]), ...lists, ...nested])
		}
		const spliced = (source: { t: number; tree: UnitTree; node: number }, table: number): string | undefined => {
			const replacements = this.replaceTable(doc.tBody, source.t, doc.eBody, table, source.tree, source.node)

			return replacements === undefined ? undefined : applied(source, replacements)
		}
		// Between two matched pairs, unmatched source and edited tables pair by how alike they are.
		let previousT = -1
		let previousE = -1

		for (let t = 0; t <= sources.length; t++) {
			const e = t < sources.length ? (match[t] ?? -1) : tables.length

			if (e < 0) continue

			const changed = sources.slice(previousT + 1, t)
			const added = tables.slice(previousE + 1, e)
			const pairs = pairTables(
				doc.tBody,
				changed.map(source => source.t),
				doc.eBody,
				added
			)

			changed.forEach((source, k) => {
				const table = added[pairs[k] ?? -1]

				if (table === undefined) this.listsGone(source.tree, source.node)
				else byTable.set(table, { source, same: false })
			})

			const source = sources[t]

			// A table as it was may hold a changed note, or start a bookmark the edit left before it.
			if (source !== undefined) byTable.set(tables[e] ?? -1, { source, same: !this.touchesDirty(tables[e] ?? -1) })

			previousT = t
			previousE = e
		}

		// Each as the text around it comes to it: its lists go on from those written before it.
		return (document, table) => {
			const known = document === doc.eBody ? byTable.get(table) : undefined

			if (known === undefined) return undefined

			const { source, same } = known
			const { writingAt } = this
			const markup = same ? raw(source, table) : spliced(source, table)

			this.writingAt = writingAt

			if (markup === undefined) {
				this.carryTable(doc.tBody, source.t, doc.eBody, table, source.tree, source.node)
				this.listsGone(source.tree, source.node)
			} else this.tablesTo = endOf(source)

			return markup
		}
	}

	// Lists before a rewrite: the w:num each list style last numbered, so a list the rewrite starts can continue it.
	// What the blocks before `region.from` set is gathered once as the asked prefix grows (from the start again when an
	// earlier block is asked for), then set on the emitter as a walk of them all would.
	private seedLists(region: Region): void {
		const doc = this.doc
		let seeded = this.seeded

		if (seeded === undefined || region.from < seeded.to) {
			seeded = { to: 0, lists: new Map(), last: undefined, used: [], numbers: new Set(), applied: 0 }
			this.seeded = seeded
		}

		for (let k = seeded.to; k < region.from; k++) {
			const block = doc.eBlocks[k]

			if (block === undefined || doc.eBody.localName(block) !== "p") continue

			const pPr = childNamed(doc.eBody, block, "pPr")
			const numPr = pPr < 0 ? -1 : childNamed(doc.eBody, pPr, "numPr")
			const numId = numPr < 0 ? undefined : doc.eBody.attribute(childNamed(doc.eBody, numPr, "numId"), "w:val")

			if (numId === undefined) continue

			const target = this.listTarget(numId)

			if (target === undefined || target.outline) continue

			seeded.lists.set(target.style, numId)
			seeded.last = numId

			if (!seeded.numbers.has(numId)) {
				seeded.numbers.add(numId)
				seeded.used.push(numId)
			}
		}

		seeded.to = Math.max(seeded.to, region.from)

		for (const [style, numId] of seeded.lists) this.emitter.lastList.set(style, numId)

		if (seeded.last !== undefined) this.emitter.last = seeded.last

		// The emitter's w:nums only grow: those set before need no setting again.
		for (; seeded.applied < seeded.used.length; seeded.applied++) this.emitter.used.add(seeded.used[seeded.applied] ?? "")
	}

	// Each changed block rewritten inside its element, where the blocks pair one to one and keep their kind and list
	// place; undefined when they do not. `apart`: one that cannot be written in its pair's element goes beside it, that
	// element out.
	private inPlace(
		units: readonly Unit[],
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		apart = false
	): Replacement[] | undefined {
		const doc = this.doc
		const emitters: InPlaceEmitter[] = []

		for (const unit of units) {
			if (unit.origin.count === 0) continue

			const tree = this.plan.tree(unit)

			if (tree.emitters === undefined) return undefined

			tree.emitters.forEach((node, k) => emitters.push({ tree, node, opaque: tree.blockOpaque?.[k], block: unit.origin.first + k }))
		}

		const out: Replacement[] = []
		const gone: InPlaceEmitter[] = []
		let numberedGone = false
		// Fewer edited blocks: those removed are found by matching (unmatched ones between two matched pair in order,
		// the rest of the source's are removed); an inserted block is no in-place rewrite.
		// Paired by what they hold (a block removed and another added keep the count, not the places).
		const pair = (unbroken: boolean): PairedBlocks => {
			const found = this.pairBlocks(tBlocks, eBlocks, doc.tBody, doc.eBody, unbroken)

			return apart ? this.partedPairs(emitters, tBlocks, eBlocks, found) : found
		}
		const drop = (of: PairedBlocks): Map<number, DroppedIndex> => {
			const found = this.droppedIndexes(units, of)

			if (apart) this.partedLists(units, emitters, tBlocks, eBlocks, of, found)

			return found
		}
		let paired = pair(false)
		let dropped = drop(paired)

		// Asked before any is written: what a write notes (its lists, its tracked changes, the source it copied) stays noted.
		// Whether blocks go among a list's items (itemPlace).
		let amid = false

		if (!this.fitsInPlace(emitters, tBlocks, eBlocks, paired, dropped, amid)) {
			if (!emitters.some(({ tree }) => tree.structural || tree.opaque !== undefined)) return undefined

			// Nothing else can write them: a paragraph split before its text may have left its page break to the new one.
			paired = pair(true)
			dropped = drop(paired)

			while (!this.fitsInPlace(emitters, tBlocks, eBlocks, paired, dropped, amid)) {
				if (amid) return undefined

				amid = true
			}
		}

		const pairs = paired.pairs
		const blocksInserted = paired.inserted
		// Blocks the edit inserted, written beside the source block before them (or before the first): never inside a
		// list item, where they would join its item (insertionPlace).
		const insert = (after: number): void => {
			const blocks = paired.inserted.get(after)
			const anchor = emitters[after < 0 ? 0 : after]

			if (blocks === undefined || anchor === undefined) return

			const inList = amid ? this.itemPlace(emitters, after, tBlocks, eBlocks, blocks) : undefined

			if (inList !== undefined) {
				const { at, items } = inList

				this.writingAt = at
				out.push({
					start: at,
					end: at,
					text: blocks
						.map(block => {
							const node = eBlocks[block] ?? -1
							const text = this.emitter.paragraph(doc.eBody, node, undefined, this.outlineLevel(doc.eBody, node))

							return items ? `<text:list-item>${text}</text:list-item>` : text
						})
						.join("")
				})
				this.written += blocks.length

				return
			}

			// Beside an index that goes whole, not inside it.
			const node = dropped.get(after < 0 ? 0 : after)?.root ?? this.insertionPlace(emitters, after) ?? anchor.node
			const before = after < 0 ? units[0] : undefined
			const at =
				before !== undefined && this.anchorsBefore(before).length > 0
					? this.anchorStart(before)
					: (after < 0 ? anchor.tree.document.start(node) : anchor.tree.document.end(node)) + anchor.tree.shift
			const index = this.doc.eIndex(eBlocks[blocks[0] ?? -1] ?? -1)

			if (index >= 0) this.seedLists({ units: [], from: index, to: index, at: 0 })

			this.writingAt = at

			// A split's new half: its characters take their span styles from the source paragraph it came from.
			const t = tBlocks[after < 0 ? 0 : after] ?? -1
			const source =
				doc.tBody.localName(t) === "p"
					? this.followed(anchor.tree.document, anchor.tree.namespaces, anchor.node, doc.tBody, t)
					: undefined

			// The halves a split adds to a paragraph with an id get ids of their own (the first keeps the source's).
			this.emitter.freshIds =
				after >= 0 && attributeOf(anchor.tree.document, anchor.tree.namespaces, anchor.node, "xml:id") !== undefined

			out.push({
				start: at,
				end: at,
				text: this.emitter.blocks(
					doc.eBody,
					blocks.map(block => eBlocks[block] ?? -1),
					() => (source === undefined ? undefined : { ...source, fresh: true })
				)
			})
			this.emitter.freshIds = false
			this.written += blocks.length
		}

		// Each unit by its first block.
		const starts = new Map<number, Unit>()
		let first = 0

		for (const unit of units) {
			if (unit.origin.count > 0) starts.set(first, unit)

			first += unit.origin.count
		}

		// In the order of the document: a list names one written before it.
		for (let k = 0; k < tBlocks.length; k++) {
			insert(k - 1)

			const unit = starts.get(k)

			// A list kept in its element continues what it continues in the edit (lists before it may have changed).
			if (unit !== undefined) {
				const { tBody, eBody } = doc
				const blocks = Array.from({ length: unit.origin.count }, (_unused, at) => k + at)
				const edited = blocks.map(at => eBlocks[pairs[at] ?? -1] ?? -1)
				const source = blocks.find(at => numIdOf(tBody, tBlocks[at] ?? -1) !== undefined) ?? k
				const paragraph = edited.find(e => e >= 0 && numIdOf(eBody, e) !== undefined) ?? edited[0] ?? -1

				this.writingAt = unit.origin.start

				const patch = paragraph < 0 ? undefined : this.listContinuation(this.plan.tree(unit), tBlocks[source] ?? -1, paragraph)

				if (patch !== undefined) out.push(patch)
			}

			// So does one within a unit where a numbered paragraph before it went, perhaps the whole list, or a save read back
			// otherwise.
			if (numberedGone || this.mode.forced.size > 0) {
				const patch = this.continuationWithin(emitters, k, tBlocks, eBlocks, pairs)

				if (patch !== undefined) out.push(patch)
			}

			const t = tBlocks[k] ?? -1
			const paired = pairs[k] ?? -1
			const e = paired < 0 ? -1 : (eBlocks[paired] ?? -1)
			const emitter = emitters[k]

			if (emitter === undefined) return undefined

			const drop = dropped.get(k)

			if (drop !== undefined) {
				if (emitter.opaque !== undefined) throw new OdtWriteRefusal("locked", `a block holding ${emitter.opaque}`)

				// The index's (or list's) first block writes what the edit kept of it in its place.
				if (k === drop.first) {
					const { root, kept } = drop

					this.listsGone(emitter.tree, root)

					const start = emitter.tree.document.start(root) + emitter.tree.shift
					const first = this.doc.eIndex(eBlocks[kept[0] ?? -1] ?? -1)

					this.writingAt = start

					if (first >= 0) this.seedLists({ units: [], from: first, to: first, at: 0 })

					out.push({
						start,
						end: emitter.tree.document.end(root) + emitter.tree.shift,
						text:
							kept.length === 0
								? ""
								: this.emitter.blocks(
										doc.eBody,
										kept.map(block => eBlocks[block] ?? -1),
										drop.texts ?? (() => undefined)
									)
					})
					this.written += kept.length
				}

				continue
			}

			// The paragraphs a deletion across paragraph marks split one element into: written together in its place.
			let last = k

			while (sameEmitter(emitters[last + 1], emitter)) last++

			if (last > k) {
				const written = this.splitInPlace(emitters, k, last, tBlocks, eBlocks, { pairs, inserted: blocksInserted })

				if (written === undefined) return undefined

				appendAll(out, written)
				k = last

				continue
			}

			if (e < 0) {
				if (emitter.opaque !== undefined) throw new OdtWriteRefusal("locked", `a block holding ${emitter.opaque}`)

				numberedGone ||= numIdOf(doc.tBody, t) !== undefined
				this.listsGone(emitter.tree, emitter.node)
				gone.push(emitter)
				this.written++

				continue
			}

			// (One that names a page style may have to name another now: replaceBlock.)
			if (!this.mode.prove && this.leavesBlock(t, e)) {
				appendAll(out, this.leftInPlace(emitter.tree, emitter.node, t, e))

				continue
			}

			// One that names another page style alone is written no more of than its start tag (replaceBlock).
			const retagged =
				!this.mode.prove &&
				doc.masters.has(e) &&
				!doc.rewritten.has(e) &&
				doc.tBody.localName(t) === "p" &&
				sameButBreak(doc.tBody, t, doc.eBody, e)

			if (emitter.opaque !== undefined && !retagged) {
				// Gate 1 locks the block; an edit that reached it anyway is refused.
				if (!this.mode.prove) throw new OdtWriteRefusal("locked", `a block holding ${emitter.opaque}`)

				this.failedBlocks.set(emitter.block, emitter.opaque)

				continue
			}

			const following = emitters[k + 1]
			// A split paragraph's element holds more than the source block after this one: none of it joins.
			const joins =
				following !== undefined && (pairs[k + 1] ?? -1) < 0 && !sameEmitter(emitters[k + 2], following)
					? { ...following, block: tBlocks[k + 1] ?? -1 }
					: undefined
			const replaced = this.replaceBlock(doc.tBody, t, doc.eBody, e, emitter.tree, emitter.node, joins)

			if (replaced === undefined) return undefined
			if (emitter.opaque !== undefined && writesWhole({ ...emitter.tree, emitters: [emitter.node] }, replaced))
				throw new OdtWriteRefusal("locked", `a block holding ${emitter.opaque}`)

			appendAll(out, replaced)
		}

		insert(tBlocks.length - 1)
		appendAll(out, this.removals(gone, out))

		return out
	}

	// Whether edited block `e` is still the source's `t` as it is written, but for the page breaks its start tag says.
	private leavesBlock(t: number, e: number): boolean {
		const { tBody, eBody } = this.doc

		return (
			(sameBlock(tBody, t, eBody, e) || (sameButBreak(tBody, t, eBody, e) && this.masterNamed(this.doc.tIndex(t)) === "")) &&
			!this.touchesDirty(e)
		)
	}

	// What such a block's element needs all the same: its page breaks, its lists, the frames in it.
	private leftInPlace(tree: UnitTree, node: number, t: number, e: number): Replacement[] {
		const { tBody } = this.doc
		const fixed = this.breakPatch(tree, node, t, e)
		const table = tBody.localName(t) === "tbl"

		return [
			...(fixed === undefined ? [] : [fixed]),
			...(table ? this.keptTableLists(tBody, t, e, tree, node) : []),
			...(table ? this.nestedTables(tree, node, t) : []),
			...this.framesWithin(tree, node, t)
		]
	}

	// Units left as they are but for the start tags naming a page style, where one holds a paragraph the translation ends a
	// section in after a table: of no element, its blocks pair with none (inPlace). Undefined where the edit changed more.
	private restarted(units: readonly Unit[], tBlocks: readonly number[], eBlocks: readonly number[]): Replacement[] | undefined {
		const { tBody, eBody, masters, rewritten } = this.doc

		if (this.mode.prove || tBlocks.length !== eBlocks.length || units.every(unit => this.plan.tree(unit).emitters !== undefined))
			return undefined

		const out: Replacement[] = []
		let at = 0

		for (const unit of units) {
			const tree = this.plan.tree(unit)
			const elements = this.sourceElements(unit)

			// (One that is such a paragraph alone is written where no table stands before it any more: writeBlocks.)
			if (elements === undefined || isCarrier(unit)) return undefined

			for (const node of elements) {
				const t = tBlocks[at] ?? -1
				const e = eBlocks[at++] ?? -1

				if (node === undefined) {
					if (!sameBlock(tBody, t, eBody, e)) return undefined
				} else if (tBody.localName(t) === "tbl" ? sameBlock(tBody, t, eBody, e) : this.leavesBlock(t, e))
					appendAll(out, this.leftInPlace(tree, node, t, e))
				else {
					const restarts = masters.has(e) && !rewritten.has(e) && sameButBreak(tBody, t, eBody, e)
					const replaced = restarts ? this.replaceBlock(tBody, t, eBody, e, tree, node, undefined) : undefined

					if (replaced === undefined || writesWhole({ ...tree, emitters: [node] }, replaced)) return undefined

					appendAll(out, replaced)
				}
			}
		}

		return out
	}

	// `paired` without the pairs an edited block cannot be written in the element of: inserted there, the source's removed.
	private partedPairs(
		emitters: readonly InPlaceEmitter[],
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		paired: PairedBlocks
	): PairedBlocks {
		const { tBody, eBody } = this.doc
		const inserted = new Map(paired.inserted)
		const pairs = paired.pairs.map((at, k) => {
			const emitter = emitters[k]

			if (
				at < 0 ||
				emitter === undefined ||
				emitter.opaque !== undefined ||
				this.replaceable(tBody, tBlocks[k] ?? -1, eBody, eBlocks[at] ?? -1, emitter.tree, emitter.node)
			)
				return at

			// Before a list whose first item goes, where its others stay.
			if (this.insertionPlace(emitters, k) === undefined && (k === 0 || this.insertionPlace(emitters, k - 1) !== undefined))
				inserted.set(k - 1, [...(inserted.get(k - 1) ?? []), at])
			else inserted.set(k, [at, ...(inserted.get(k) ?? [])])

			return -1
		})

		return { ...paired, pairs, inserted }
	}

	// Lists of paragraphs with blocks the edit put among their items that no item can hold, such as a table: each list goes
	// whole (into `dropped`), written anew around them.
	private partedLists(
		units: readonly Unit[],
		emitters: readonly InPlaceEmitter[],
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		paired: PairedBlocks,
		dropped: Map<number, DroppedIndex>
	): void {
		const texts = remembered(() => this.textsOf(units, tBlocks, eBlocks))

		for (const after of [...paired.inserted.keys()]) {
			const emitter = emitters[after]

			if (emitter === undefined || dropped.has(after) || this.insertionPlace(emitters, after) !== undefined) continue

			const { tree } = emitter
			const root = outerList(tree, emitter.node)
			const within = (k: number): boolean => {
				const at = emitters[k]

				return at?.tree === tree && outerList(tree, at.node) === root
			}
			let first = after
			let end = after + 1

			while (within(first - 1)) first--
			while (within(end)) end++

			if (root < 0 || tBlocks.slice(first, end).some(block => this.doc.tBody.localName(block) !== "p")) continue

			const kept: number[] = []

			for (let k = first; k < end; k++) {
				const at = paired.pairs[k] ?? -1

				if (at >= 0) kept.push(at)
				if (k === end - 1) continue

				appendAll(kept, paired.inserted.get(k) ?? [])
				paired.inserted.delete(k)
			}

			this.dropPatches(units, tree, root)

			const list: DroppedIndex = { root, first, kept, texts: node => texts(0)(node) }

			for (let k = first; k < end; k++) dropped.set(k, list)
		}
	}

	// The start tag of a list the block `k` begins within its unit, as the list continues now; undefined where it says so.
	private continuationWithin(
		emitters: readonly InPlaceEmitter[],
		k: number,
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		pairs: readonly number[]
	): Replacement | undefined {
		const [before, emitter] = [emitters[k - 1], emitters[k]]

		if (emitter === undefined || (pairs[k] ?? -1) < 0) return undefined

		const { tree, node } = emitter
		const list = outerList(tree, node)

		if (list < 0 || list === tree.node || (before?.tree === tree && list === outerList(tree, before.node))) return undefined

		this.writingAt = tree.document.start(list) + tree.shift

		try {
			return this.listContinuation(tree, tBlocks[k] ?? -1, eBlocks[pairs[k] ?? -1] ?? -1, list)
		} catch (error) {
			// It says what it said: the proof tells what shows.
			if (error instanceof OdtWriteRefusal) return undefined

			throw error
		}
	}

	// Whether inPlace can write each block of a region in its place. `amid`: some among a list's items (itemPlace).
	private fitsInPlace(
		emitters: readonly InPlaceEmitter[],
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		paired: PairedBlocks,
		dropped: ReadonlyMap<number, DroppedIndex>,
		amid: boolean
	): boolean {
		const { tBody, eBody } = this.doc

		if (emitters.length < tBlocks.length) return false

		// An index that goes whole takes its paragraphs with it.
		if (
			numberPasses(
				emitters.filter((_emitter, k) => !dropped.has(k)),
				paired.pairs.filter((_at, k) => !dropped.has(k))
			)
		)
			return false

		for (const [after, blocks] of paired.inserted) {
			const anchor = emitters[Math.max(0, after)]
			const drop = dropped.get(Math.max(0, after))

			// Among the pieces of a split paragraph they are written with them.
			if (anchor !== undefined && after >= 0 && drop === undefined && sameEmitter(emitters[after + 1], anchor)) continue

			// Paragraphs a deletion took the marks of are one ODF paragraph with the paragraph after them.
			if (anchor === undefined || blocks.some(block => hasDeletedMark(eBody, eBlocks[block] ?? -1))) return false

			if (amid && this.itemPlace(emitters, after, tBlocks, eBlocks, blocks) !== undefined) continue
			if (drop === undefined ? this.insertionPlace(emitters, after) === undefined : listItem(anchor.tree, drop.root)) return false
		}

		for (let k = 0; k < tBlocks.length; k++) {
			const emitter = emitters[k]

			if (emitter === undefined || dropped.has(k)) continue

			let last = k

			while (sameEmitter(emitters[last + 1], emitter)) last++

			if (last > k) {
				if (this.splitPieces(emitters, k, last, tBlocks, eBlocks, paired) === undefined) return false

				k = last

				continue
			}

			const t = tBlocks[k] ?? -1
			const e = eBlocks[paired.pairs[k] ?? -1] ?? -1

			if (e < 0) continue
			if (hasDeletedMark(eBody, e)) return false

			if (
				emitter.opaque === undefined &&
				!this.replaceable(tBody, t, eBody, e, emitter.tree, emitter.node) &&
				(this.mode.prove || !sameBlock(tBody, t, eBody, e) || this.touchesDirty(e))
			)
				return false
		}

		return true
	}

	// The source element beside which blocks inserted after the source block `after` are written (-1: before the first): its
	// own, or the whole list it ends (or starts) where nothing else could write them; undefined inside a list.
	private insertionPlace(emitters: readonly InPlaceEmitter[], after: number): number | undefined {
		const anchor = emitters[Math.max(0, after)]

		if (anchor === undefined) return undefined

		const { tree, node } = anchor

		if (!listItem(tree, node)) return node
		if (!tree.structural) return undefined

		const { document } = tree
		const list = outerList(tree, node)
		const next = after < 0 ? undefined : emitters[after + 1]

		for (let at = next?.tree === tree ? next.node : -1; at > 0; at = document.parent(at)) if (at === list) return undefined

		return list < 0 || listItem(tree, list) ? undefined : list
	}

	// Where paragraphs inserted after the source block `after` (-1: before the first) go in a list that can only be written in
	// place, being of its w:num and level: as items of their own (`items`) beside the one it ends (or starts), without a number
	// beside it in its item. Undefined for any others.
	private itemPlace(
		emitters: readonly InPlaceEmitter[],
		after: number,
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		inserted: readonly number[]
	): { readonly at: number; readonly items: boolean } | undefined {
		const { tBody, eBody } = this.doc
		const anchor = emitters[Math.max(0, after)]
		const numbering = numberingOf(tBody, tBlocks[Math.max(0, after)] ?? -1)

		if (anchor === undefined || this.insertionPlace(emitters, after) !== undefined) return undefined

		const { tree, node } = anchor
		const { document, shift } = tree
		const item = document.parent(node)

		if (!tree.structural && tree.opaque === undefined) return undefined
		if (inserted.some(k => eBody.localName(eBlocks[k] ?? -1) !== "p")) return undefined

		const numbers = new Set(inserted.map(k => numberingOf(eBody, eBlocks[k] ?? -1)))

		// (Without numbers they go on the item of a numbered one too.)
		if (numbers.size !== 1 || !(numbers.has(numbering) || (after >= 0 && numbers.has("")))) return undefined
		if (numbers.has("")) return { at: (after < 0 ? document.start(node) : document.end(node)) + shift, items: false }
		if (elementName(document, tree.namespaces, item) !== "text:list-item") return undefined
		if (after >= 0) return document.nextSiblingElement(node) < 0 ? { at: document.end(item) + shift, items: true } : undefined

		return document.firstChildElement(item) === node && !beginsStartValue(tree, node)
			? { at: document.start(item) + shift, items: true }
			: undefined
	}

	// The source blocks [first, last] one paragraph element holds (a deletion across paragraph marks split it) as the
	// edited blocks they became: one ODF paragraph for each run of edited paragraphs whose marks a deletion took and the
	// paragraph after them. Undefined where they cannot be written in the element's place.
	private splitPieces(
		emitters: readonly InPlaceEmitter[],
		first: number,
		last: number,
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		paired: Pick<PairedBlocks, "pairs" | "inserted">
	): SplitPieces | undefined {
		const doc = this.doc
		const emitter = emitters[first]

		if (emitter === undefined) return undefined

		const { tree, node } = emitter
		const t = tBlocks[first] ?? -1
		const range: number[] = []
		let opaque: string | undefined
		let same = !this.mode.prove

		for (let k = first; k <= last; k++) {
			const e = paired.pairs[k] ?? -1

			opaque ??= emitters[k]?.opaque

			if (e >= 0) range.push(e)

			same &&= e >= 0 && sameBlock(doc.tBody, tBlocks[k] ?? -1, doc.eBody, eBlocks[e] ?? -1) && !this.touchesDirty(eBlocks[e] ?? -1)

			if (k < last) {
				const inserted = paired.inserted.get(k)

				if (inserted !== undefined) {
					appendAll(range, inserted)
					same = false
				}
			}
		}

		if (range.some((at, k) => at !== (range[0] ?? 0) + k)) return undefined
		if (same || opaque !== undefined || range.length === 0) return { same, opaque, paragraphs: [] }

		const blocks = range.map(at => eBlocks[at] ?? -1)

		// A deletion going on past them joins a paragraph after them: not theirs alone.
		if (hasDeletedMark(doc.eBody, blocks[blocks.length - 1] ?? -1)) return undefined

		const paragraphs: number[][] = []
		let open: number[] = []

		for (const block of blocks) {
			if (doc.eBody.localName(block) !== "p") return undefined

			open.push(block)

			if (!hasDeletedMark(doc.eBody, block)) {
				paragraphs.push(open)
				open = []
			}
		}

		const numbering = numberingOf(doc.tBody, t)
		const fits =
			paragraphs.length === 1
				? this.replaceable(doc.tBody, t, doc.eBody, blocks[0] ?? -1, tree, node, blocks.length > 1)
				: // Each in the list the element is in (none outside one), at its level.
					splitAlone(tree, node) && paragraphs.every(([head]) => numberingOf(doc.eBody, head ?? -1) === numbering)

		return fits ? { same, opaque, paragraphs } : undefined
	}

	// Those pieces written in the element's place. Inside a list item, each further paragraph gets an item of its own at
	// the same level.
	private splitInPlace(
		emitters: readonly InPlaceEmitter[],
		first: number,
		last: number,
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		paired: Pick<PairedBlocks, "pairs" | "inserted">
	): Replacement[] | undefined {
		const doc = this.doc
		const emitter = emitters[first]
		const pieces = this.splitPieces(emitters, first, last, tBlocks, eBlocks, paired)

		if (emitter === undefined || pieces === undefined) return undefined

		const { tree, node } = emitter
		const { opaque, paragraphs } = pieces
		const t = tBlocks[first] ?? -1

		if (pieces.same) return this.framesWithin(tree, node, t)

		if (opaque !== undefined) {
			// Gate 1 locks the block; an edit that reached it anyway is refused.
			if (!this.mode.prove) throw new OdtWriteRefusal("locked", `a block holding ${opaque}`)

			this.failedBlocks.set(emitter.block, opaque)

			return []
		}

		// Blocks inserted between the pieces are written with them.
		for (let k = first; k < last; k++) paired.inserted.delete(k)

		if (paragraphs.length === 0) {
			this.written++

			return [{ ...this.removal(tree, node), text: "" }]
		}

		if (paragraphs.length === 1) {
			const [head, ...following] = paragraphs[0] ?? []

			return this.replaceBlock(doc.tBody, t, doc.eBody, head ?? -1, tree, node, undefined, following)
		}

		const parent = tree.document.parent(node)
		const parentName = parent > 0 ? elementName(tree.document, tree.namespaces, parent) : ""
		const item = parentName === "text:list-item" || parentName === "text:list-header"
		const start = tree.document.start(node) + tree.shift
		let text = ""

		this.writingAt = start

		for (const [k, [head, ...following]] of paragraphs.entries()) {
			if (k > 0 && item) text += `</${parentName}><${parentName}>`

			text += this.emitter.paragraph(
				doc.eBody,
				head ?? -1,
				k === 0
					? paragraphSource(tree, node, doc.tBody, t, this.context.chains, this.tableSpacing?.shift(doc.tBody, t))
					: undefined,
				this.outlineLevel(doc.eBody, head ?? -1),
				undefined,
				following
			)
		}

		this.written += paragraphs.reduce((sum, blocks) => sum + blocks.length, 0)

		return [{ start, end: tree.document.end(node) + tree.shift, text }]
	}

	// Index elements (read as a TOC field), at any depth of a unit, whose field the edit no longer holds, by each of
	// their source blocks (indexes into tBlocks), with the edited blocks (indexes into eBlocks, in order) that took the
	// place of their paragraphs: the index goes whole, its definition with it (kept, its next update would bring the
	// entries back), and those blocks are written in its place as body paragraphs. Blocks inserted within it are taken
	// from `paired.inserted`.
	private droppedIndexes(units: readonly Unit[], paired: PairedBlocks): Map<number, DroppedIndex> {
		const dropped = new Map<number, DroppedIndex>()

		if (paired.tSpans.length === 0) return dropped

		const within = (at: number): boolean => paired.eSpans.some(([first, last]) => at >= first && at <= last)
		const spanned = (from: number, to: number): boolean => paired.tSpans.some(([first, last]) => first < to && last >= from)
		let from = 0

		for (const unit of units) {
			const count = unit.origin.count
			const unitFrom = from

			from += count

			if (count === 0 || !spanned(unitFrom, from)) continue

			const tree = this.plan.tree(unit)
			const emitters = tree.emitters

			if (emitters === undefined) continue

			const document = tree.document
			const top = document.documentElement()
			// Each node's nearest index element ancestor (itself included), -1 for none: memoized, so a unit's walk
			// is linear in its nodes.
			const indexOf = new Map<number, number>()
			const indexAt = (node: number): number => {
				const path: number[] = []
				let at = node
				let found = -1

				while (at > 0 && at !== top) {
					const known = indexOf.get(at)

					if (known !== undefined) {
						found = known
						break
					}

					path.push(at)

					if (TOC_INDEXES.has(elementName(document, tree.namespaces, at))) {
						found = at
						break
					}

					at = document.parent(at)
				}

				for (const visited of path) indexOf.set(visited, found)

				return found
			}

			for (let k = 0; k < emitters.length;) {
				const root = indexAt(emitters[k] ?? -1)
				let end = k + 1

				while (end < emitters.length && root >= 0 && indexAt(emitters[end] ?? -1) === root) end++

				const first = unitFrom + k
				const to = unitFrom + end

				k = end

				if (root < 0 || !spanned(first, to)) continue

				const kept: number[] = []
				let field = false

				for (let t = first; t < to; t++) {
					const e = paired.pairs[t] ?? -1

					if (e >= 0) {
						kept.push(e)
						field ||= within(e)
					}

					// Inserted after the index's last block, it stays after the index.
					if (t < to - 1) appendAll(kept, paired.inserted.get(t) ?? [])
				}

				if (field) continue

				for (let t = first; t < to - 1; t++) paired.inserted.delete(t)

				this.dropPatches([unit], tree, root)

				const index: DroppedIndex = { root, first, kept }

				for (let t = first; t < to; t++) dropped.set(t, index)
			}
		}

		return dropped
	}

	// Start tags restyled within an element that goes whole go with it.
	private dropPatches(units: readonly Unit[], tree: UnitTree, root: number): void {
		const start = tree.document.start(root) + tree.shift
		const stop = tree.document.end(root) + tree.shift

		for (const unit of units) {
			const patches = this.plan.tree(unit) === tree ? this.unitPatches.get(unit.index) : undefined

			if (patches === undefined) continue

			const rest = patches.filter(patch => patch.start < start || patch.start >= stop)

			if (rest.length > 0) this.unitPatches.set(unit.index, rest)
			else this.unitPatches.delete(unit.index)
		}
	}

	// For each source block, the edited block it became (-1: removed), and the edited blocks inserted after each source
	// block (by its index; -1: before the first). Tables of contents both sides hold pair apart from the blocks around
	// them: their entries, their code in the first and their end in the last, stay within their index. `unbroken`: blocks
	// alike but for a page break before them match, and one changed takes the place of one of its kind in a list.
	private pairBlocks(
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		tDoc: XmlDocument = this.doc.tBody,
		eDoc: XmlDocument = this.doc.eBody,
		unbroken = false
	): PairedBlocks {
		// But for what a section break in it says of headers and footers, the page's alone.
		const plain = (document: XmlDocument, block: number): Uint8Array =>
			sectionEnd(document, block) < 0 ? document.raw(block) : encodeUtf8(decodeUtf8(document.raw(block)).replace(HEADER_SETUP, ""))
		const key = (document: XmlDocument, block: number): string => {
			const raw = plain(document, block)

			return unbroken && document.localName(block) === "p"
				? decodeUtf8(raw).replace(PAGE_BREAK, "").replace(NO_PROPERTIES, "")
				: `${fnv(raw)}:${raw.length}`
		}
		const tKeys = tBlocks.map(block => key(tDoc, block))
		const eKeys = eBlocks.map(block => key(eDoc, block))
		const out = new Array<number>(tBlocks.length).fill(-1)
		const inserted = new Map<number, number[]>()
		const tSpans = tocSpans(tDoc, tBlocks)
		const eSpans = tocSpans(eDoc, eBlocks)
		const cuts: [number, number][] = []

		if (tSpans.length > 0 && tSpans.length === eSpans.length) {
			tSpans.forEach(([tFirst, tLast], k) => {
				const [eFirst, eLast] = eSpans[k] ?? [0, 0]

				cuts.push([tFirst, eFirst], [tLast + 1, eLast + 1])
			})
		}

		cuts.push([tBlocks.length, eBlocks.length])

		let tFrom = 0
		let eFrom = 0

		for (const [tTo, eTo] of cuts) {
			const match = matchBlocks(tKeys.slice(tFrom, tTo), eKeys.slice(eFrom, eTo))
			let previousT = tFrom - 1
			let previousE = eFrom - 1

			// Of like list paragraphs the first is the source's: one put before it would take its number.
			// (Only past blocks the edit has more of: the source's without a match before it keep a place there.)
			for (let k = 0, past = -1, last = -1; k < match.length; k++) {
				let e = match[k] ?? -1

				if (e < 0) continue

				if (numberingOf(eDoc, eBlocks[e + eFrom] ?? -1) !== "")
					while (e - past > k - last && eKeys[e + eFrom - 1] === eKeys[e + eFrom]) e--

				out[tFrom + k] = e + eFrom
				past = e
				last = k
			}

			if (tDoc === this.doc.tBody && eDoc === this.doc.eBody && this.mode.plain !== true)
				this.pairPageStarts(tBlocks, eBlocks, out, [tFrom, tTo], [eFrom, eTo])

			this.pairChangedTables(tDoc, tBlocks, eDoc, eBlocks, out, [tFrom, tTo], [eFrom, eTo])

			for (let t = tFrom; t <= tTo; t++) {
				const e = t < tTo ? (out[t] ?? -1) : eTo

				if (e < 0) continue

				if (t - previousT > 1 || e - previousE > 1) {
					// Changed blocks pair in order with the source blocks between; the rest were removed, or inserted after the
					// pair before them.
					let after = previousT
					let at = previousE + 1
					const insert = (to: number): void => {
						if (to <= at) return

						const blocks = Array.from({ length: to - at }, (_unused, k) => at + k)
						const known = inserted.get(after)

						if (known === undefined) inserted.set(after, blocks)
						else appendAll(known, blocks)
					}

					pairChanged(tDoc, tBlocks.slice(previousT + 1, t), eDoc, eBlocks.slice(previousE + 1, e), unbroken).forEach(
						(place, k) => {
							if (place < 0) return

							const paired = previousE + 1 + place

							insert(paired)
							after = previousT + 1 + k
							at = paired + 1
							out[after] = paired
						}
					)
					insert(e)
				}

				previousT = t
				previousE = e
			}

			tFrom = tTo
			eFrom = eTo
		}

		if (tDoc === this.doc.tBody && eDoc === this.doc.eBody)
			out.forEach((e, t) => {
				if (e >= 0) this.unstart(tBlocks[t] ?? -1, eBlocks[e] ?? -1)
			})

		return { pairs: out, inserted, tSpans, eSpans }
	}

	// Where blocks came or went before one a key matched, the paragraph right before it paired in `out` with the source's that
	// names a page style and shows the same text and page break: only written from that one it names it still.
	private pairPageStarts(
		tBlocks: readonly number[],
		eBlocks: readonly number[],
		out: number[],
		[tFrom, tTo]: readonly [number, number],
		[eFrom, eTo]: readonly [number, number]
	): void {
		const { tBody, eBody } = this.doc
		let firstT = tFrom
		let firstE = eFrom

		for (let t = tFrom; t <= tTo; t++) {
			const e = t < tTo ? (out[t] ?? -1) : eTo

			if (e < 0) continue

			const was = tBlocks[t - 1] ?? -1
			const now = eBlocks[e - 1] ?? -1

			if (
				t > firstT &&
				e > firstE &&
				t - firstT !== e - firstE &&
				tBody.localName(was) === "p" &&
				eBody.localName(now) === "p" &&
				breaksPageBefore(tBody, was) &&
				breaksPageBefore(eBody, now) &&
				styleOf(tBody, was) === styleOf(eBody, now) &&
				tBody.textContent(was) === eBody.textContent(now) &&
				this.masterNamed(this.doc.tIndex(was)) !== ""
			) {
				out[t - 1] = e - 1
				this.optional()
			}

			firstT = t + 1
			firstE = e + 1
		}
	}

	// Among the blocks of a range no key matched, the tables that show something alike paired in `out`, whatever came or
	// went beside them.
	private pairChangedTables(
		tDoc: XmlDocument,
		tBlocks: readonly number[],
		eDoc: XmlDocument,
		eBlocks: readonly number[],
		out: number[],
		[tFrom, tTo]: readonly [number, number],
		[eFrom, eTo]: readonly [number, number]
	): void {
		const tablesOf = (document: XmlDocument, blocks: readonly number[], from: number, to: number): number[] => {
			const places: number[] = []

			for (let k = from; k < to; k++) if (document.localName(blocks[k] ?? -1) === "tbl") places.push(k)

			return places
		}
		let previousT = tFrom
		let previousE = eFrom

		for (let t = tFrom; t <= tTo; t++) {
			const e = t < tTo ? (out[t] ?? -1) : eTo

			if (e < 0) continue

			// One block changed alone pairs with what stands in its place.
			if (t - previousT > 1 || e - previousE > 1) {
				const was = tablesOf(tDoc, tBlocks, previousT, t)
				const now = was.length === 0 ? [] : tablesOf(eDoc, eBlocks, previousE, e)

				if (now.length > 0)
					pairTables(
						tDoc,
						was.map(k => tBlocks[k] ?? -1),
						eDoc,
						now.map(k => eBlocks[k] ?? -1),
						true
					).forEach((at, k) => {
						if (at >= 0) out[was[k] ?? -1] = now[at] ?? -1
					})
			}

			previousT = t + 1
			previousE = e + 1
		}
	}

	// Removed blocks' elements taken out, each with the lists and items left empty: the next list would go on with the count of
	// an empty one. `beside`: what else is written there.
	private removals(gone: readonly { readonly tree: UnitTree; readonly node: number }[], beside: readonly Replacement[]): Replacement[] {
		const out: Replacement[] = []
		const nodesOf = new Map<UnitTree, Set<number>>()

		for (const { tree, node } of gone) nodesOf.set(tree, (nodesOf.get(tree) ?? new Set()).add(node))

		for (const [tree, nodes] of nodesOf) {
			const { document, namespaces, shift } = tree
			const emptied = remembered(
				(at: number): boolean =>
					nodes.has(at) ||
					(/^text:list(?:-item|-header)?$/u.test(elementName(document, namespaces, at)) &&
						elementsOf(document, at).every(emptied))
			)
			const lists = new Map<number, boolean>()

			for (const node of nodes) {
				let list = -1

				for (let at = document.parent(node); at > 0 && emptied(at); at = document.parent(at))
					if (elementName(document, namespaces, at) === "text:list") list = at

				if (list >= 0 && !lists.has(list)) {
					const [start, end] = [document.start(list) + shift, document.end(list) + shift]
					// (Not one that another list of the source names, which starts anew without it.)
					const whole =
						!beside.some(item => item.end > start && item.start < end) &&
						!this.namedLists().some(id => indexOf(document.raw(list), id, 0) >= 0)

					lists.set(list, whole)

					if (whole) {
						out.push({ start, end, text: "" })
						this.removedLists.add(start)
					}
				}

				if (lists.get(list) !== true) out.push({ ...this.removal(tree, node), text: "" })

				const item = document.parent(node)
				let next = document.firstChildElement(item) === node ? node : -1

				while (next >= 0 && nodes.has(next)) next = document.nextSiblingElement(next)

				if (next < 0 || !/^text:[ph]$/u.test(elementName(document, namespaces, next))) continue

				const place = unnumberedItem(tree, item, at => !emptied(at))

				if (place === undefined) continue
				if (place.before >= 0) {
					out.push({ start: document.contentEnd(place.before) + shift, end: document.openEnd(item) + shift, text: "" })

					continue
				}

				const name = document.name(item)
				const header = name.replace(/item$/u, "header")
				const open = decodeUtf8(document.bytes, document.start(item), document.openEnd(item))

				out.push(
					{
						start: document.start(item) + shift,
						end: document.openEnd(item) + shift,
						text: `<${header}${open.slice(name.length + 1).replace(/\stext:start-value\s*=\s*(?:"[^"]*"|'[^']*')/u, "")}`
					},
					{ start: document.contentEnd(item) + shift, end: document.end(item) + shift, text: `</${header}>` }
				)
			}
		}

		return out
	}

	private named: readonly Uint8Array[] | undefined

	// The xml:id attributes of the lists that lists of the source name (text:continue-list, Part 3 §19.785).
	private namedLists(): readonly Uint8Array[] {
		return (this.named ??= Array.from(
			new Set(
				Array.from(decodeUtf8(this.plan.contentBytes).matchAll(/:continue-list\s*=\s*["']([^"']*)/gu), match => match[1] ?? "")
			),
			id => encodeUtf8(` xml:id="${id}"`)
		))
	}

	// The span a removed block takes with it: its element, or the list item it alone made.
	private removal(tree: UnitTree, node: number): { start: number; end: number } {
		let at = node
		const parent = tree.document.parent(node)
		const parentName = parent > 0 ? elementName(tree.document, tree.namespaces, parent) : ""

		if (
			(parentName === "text:list-item" || parentName === "text:list-header") &&
			tree.document.firstChildElement(parent) === node &&
			tree.document.nextSiblingElement(node) < 0
		) {
			at = parent
		}

		return { start: tree.document.start(at) + tree.shift, end: tree.document.end(at) + tree.shift }
	}

	// Also a numbered list's in a save that writes those anew (WriteMode.plainLists).
	private touchesDirty(block: number): boolean {
		if (this.mode.plainLists && indexOf(this.doc.eBody.raw(block), NUMBERED, 0) >= 0) return true
		if (this.tableSpacing?.respaced.has(block) === true) return true
		// One that read back otherwise for tab stops or a direction its styles alone cannot give.
		if (
			(this.mode.forced.size > 0 || this.mode.plainLists) &&
			this.mode.plain !== true &&
			this.context.sourceChains !== undefined &&
			paragraphsIn(this.doc.eBody, block).some(paragraph => this.emitter.restyled(this.doc.eBody, paragraph))
		)
			return true

		return this.doc.keys(this.doc.eBody, [block], true)[0]?.startsWith("dirty") === true
	}

	// Whether replaceBlock can write the edited block (`followed`: with those after it) in the source block's element.
	private replaceable(
		tDoc: XmlDocument,
		t: number,
		eDoc: XmlDocument,
		e: number,
		tree: UnitTree,
		node: number,
		followed = false
	): boolean {
		const local = tDoc.localName(t)
		const name = elementName(tree.document, tree.namespaces, node)

		if (eDoc.localName(e) !== local) return false
		if (local !== "p") return local === "tbl" && name === "table:table"
		if (name !== "text:p" && name !== "text:h") return false

		const was = numberingOf(tDoc, t)
		const now = numberingOf(eDoc, e)

		// A paragraph put in a list where it stood: its element becomes the list.
		return (
			was === now ||
			(!followed && was === "" && now !== "" && tDoc === this.doc.tBody && !inList(tree, node) && this.doc.eIndex(e) >= 0)
		)
	}

	// One block rewritten in its source element: a paragraph's content and style, a table's changed rows.
	private replaceBlock(
		tDoc: XmlDocument,
		t: number,
		eDoc: XmlDocument,
		e: number,
		tree: UnitTree,
		node: number,
		joins?: { readonly tree: UnitTree; readonly node: number; readonly block: number },
		following: readonly number[] = []
	): Replacement[] | undefined {
		if (!this.replaceable(tDoc, t, eDoc, e, tree, node, following.length > 0)) return undefined

		const start = tree.document.start(node) + tree.shift
		const end = tree.document.end(node) + tree.shift

		if (tDoc.localName(t) === "p") {
			// Paragraphs one with those after them (a deletion took their marks): written whole, in the source's place.
			if (following.length > 0) {
				this.written += 1 + following.length

				return [
					{
						start,
						end,
						text: this.emitter.paragraph(
							eDoc,
							e,
							paragraphSource(tree, node, tDoc, t, this.context.chains, this.tableSpacing?.shift(tDoc, t)),
							this.outlineLevel(tDoc, t),
							undefined,
							following
						)
					}
				]
			}

			if (numberingOf(tDoc, t) !== numberingOf(eDoc, e)) {
				// A paragraph put in a list where it stood: its element becomes the list (the lists before it known).
				const index = this.doc.eIndex(e)

				this.seedLists({ units: [], from: index, to: index, at: 0 })
				this.written++
				this.writingAt = start

				if (eDoc === this.doc.eBody) this.keepMaster(tree, node, e)

				const text = this.followed(tree.document, tree.namespaces, node, tDoc, t)

				return [{ start, end, text: this.emitter.blocks(eDoc, [e], () => text) }]
			}

			// Put in another style, it keeps starting the page style the one it had names, as its section goes by now; in another
			// place, it starts none.
			if (eDoc === this.doc.eBody && this.doc.eIndex(e) >= 0) {
				const named = this.styleMaster("paragraph", attributeNamed(tree, node, "text:style-name"))

				if (
					styleOf(tDoc, t) !== styleOf(eDoc, e) ||
					!this.startsPageStyle(e) ||
					this.pagesRenamed ||
					(named !== "" && this.masterNow(e, named) !== named)
				)
					this.keepMaster(tree, node, e)
			}

			// Its text as it was, only its page style now another: its start tag restyled, its content kept.
			const master = eDoc === this.doc.eBody ? this.doc.masters.get(e) : undefined
			const restyled =
				master === undefined ||
				this.doc.rewritten.has(e) ||
				// The space a table beside it had there is its own now, or none.
				(this.tableSpacing?.respaced.has(e) === true && !this.tableSpacing.owesAsMuch(t, e)) ||
				!sameButBreak(tDoc, t, eDoc, e) ||
				this.doc.touchesDirty(eDoc, e)
					? undefined
					: this.restyledStart(
							tree,
							node,
							master,
							this.ownBreaks(tree, node, t, e),
							this.numberOf(e, "paragraph", attributeNamed(tree, node, "text:style-name"))
						)

			if (restyled !== undefined) {
				this.written++

				return [restyled]
			}

			const source = paragraphSource(tree, node, tDoc, t, this.context.chains, this.tableSpacing?.shift(tDoc, t))

			if (tDoc === this.doc.tBody && this.ownBreaks(tree, node, t, e).has("fo:break-before")) this.detached.add(e)

			this.written++

			return [
				{
					start,
					end,
					text: this.emitter.paragraph(
						eDoc,
						e,
						source,
						this.outlineLevel(tDoc, t),
						joins === undefined || eDoc !== this.doc.eBody
							? this.followed(tree.document, tree.namespaces, node, tDoc, t)
							: this.joined(
									this.followed(tree.document, tree.namespaces, node, tDoc, t),
									{ tree, node },
									t,
									joins,
									joins.block,
									e
								)
					)
				}
			]
		}

		const replaced = this.replaceTable(tDoc, t, eDoc, e, tree, node)

		if (replaced !== undefined || this.mode.prove) return replaced

		// Its columns, properties or header rows are others: the table written anew in its place.
		this.writingAt = start
		this.carryTable(tDoc, t, eDoc, e, tree, node)
		this.listsGone(tree, node)
		this.written++

		return [{ start, end, text: this.emitter.blocks(eDoc, [e]) }]
	}

	// The outline level of a heading the outline style numbers (its text:h keeps that numbering).
	outlineLevel(document: XmlDocument, paragraph: number): number | undefined {
		const pPr = childNamed(document, paragraph, "pPr")
		const numPr = pPr < 0 ? -1 : childNamed(document, pPr, "numPr")

		if (numPr < 0) return undefined

		const numId = document.attribute(childNamed(document, numPr, "numId"), "w:val")

		if (numId === undefined || this.listTarget(numId)?.outline !== true) return undefined

		return Number(document.attribute(childNamed(document, numPr, "ilvl"), "w:val") ?? "0")
	}

	private resolver: OdfStyleResolver | undefined
	// Start tags of kept or rewritten-in-place units the edit restyles (a text:section given its new columns).
	private readonly unitPatches = new Map<number, Replacement[]>()

	// A section on the page before it (an ODF text:section, Part 3 §5.4): its columns are its section style's
	// (§17.12 style:columns), written as a style of its own; the page is the page's (`shared`, its section as edited),
	// and set up there. `opens`: it opens its page, which may be set up otherwise too. Whether the page is as it was.
	private sectionColumns(section: number, edited: number, shared: number, opens: boolean): boolean {
		const doc = this.doc
		const tDoc = doc.tBody
		const eDoc = doc.eBody
		// style:section-properties (Part 3) holds a section's columns, background and side indents: no page size,
		// orientation, vertical margins or headers. A page set up otherwise is a page style, which starts a new page
		// (style:master-page-name), and a continuous section has none: it is set up only as its page is.
		const names = new Set<string>()

		for (const [document, sectPr] of [
			[tDoc, section],
			[eDoc, edited]
		] as const) {
			for (let child = document.firstChildElement(sectPr); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				if (local !== "cols" && local !== "type" && !NOTE_PROPERTIES.has(local)) names.add(local)
			}
		}

		const property = (document: XmlDocument, sectPr: number, local: string): string => {
			const child = childNamed(document, sectPr, local)

			return child < 0 ? "" : canonicalElement(document, child)
		}

		let samePage = true

		for (const local of names) {
			const now = property(eDoc, edited, local)

			if (now === property(tDoc, section, local)) continue

			if (opens) {
				samePage = false

				continue
			}

			if ((local === "pgSz" || local === "pgMar") && now === property(eDoc, shared, local)) continue

			throw new OdtWriteRefusal(
				"sections",
				"page setup of a section that shares its page (an ODF text:section has no page of its own)"
			)
		}

		const shares = (document: XmlDocument, sectPr: number): string => {
			const child = childNamed(document, sectPr, "cols")

			// Columns of unequal widths are shares of the page's, which they follow.
			return child >= 0 && document.attribute(child, "w:equalWidth") === "0"
				? `unequal ${document.attribute(child, "w:num") ?? ""}`
				: property(document, sectPr, "cols")
		}

		if (shares(eDoc, edited) === shares(tDoc, section)) return samePage

		const paragraph = tDoc.parent(tDoc.parent(section))
		const index = doc.tBlocks.indexOf(paragraph)
		const unit = this.unitOf(index)
		const tree = unit === undefined ? undefined : this.plan.tree(unit)
		let node = tree?.emitters?.[index - (unit?.origin.first ?? 0)] ?? -1

		while (tree !== undefined && node > 0 && elementName(tree.document, tree.namespaces, node) !== "text:section")
			node = tree.document.parent(node)

		if (unit === undefined || tree === undefined || node <= 0)
			throw new OdtWriteRefusal("sections", "the columns of a section the writer cannot find")

		const cols = childNamed(eDoc, edited, "cols")
		const columns = columnsMarkup(
			Number(eDoc.attribute(cols, "w:num") ?? "1") || 1,
			Number(eDoc.attribute(cols, "w:space") ?? "0"),
			eDoc.attribute(cols, "w:sep") === "1",
			eDoc.attribute(cols, "w:equalWidth")
		)
		const sourceName = attributeNamed(tree, node, "text:style-name")
		const prologue = this.plan.prologueDocument
		const namespaces = new Namespaces(prologue)
		let attributes = ""
		let inner = ""
		let rest = ""

		// The source style's other properties kept.
		for (
			let container = prologue.firstChildElement(prologue.documentElement());
			container >= 0;
			container = prologue.nextSiblingElement(container)
		) {
			if (elementName(prologue, namespaces, container) !== "office:automatic-styles") continue

			for (let style = prologue.firstChildElement(container); style >= 0; style = prologue.nextSiblingElement(style)) {
				if (
					elementName(prologue, namespaces, style) !== "style:style" ||
					attributeOf(prologue, namespaces, style, "style:name") !== sourceName
				)
					continue
				if (attributeOf(prologue, namespaces, style, "style:family") !== "section") continue

				for (const attribute of prologue.attributes(style)) {
					const canonical = canonicalAttribute(namespaces, style, attribute.name)

					if (canonical !== "style:name" && canonical !== "style:family" && !attribute.name.startsWith("xmlns"))
						attributes += ` ${canonical}="${esc(attribute.value)}"`
				}

				for (let child = prologue.firstChildElement(style); child >= 0; child = prologue.nextSiblingElement(child)) {
					if (elementName(prologue, namespaces, child) !== "style:section-properties") {
						rest += decodeUtf8(prologue.raw(child))

						continue
					}

					for (const attribute of prologue.attributes(child)) {
						if (!attribute.name.startsWith("xmlns"))
							inner += ` ${canonicalAttribute(namespaces, child, attribute.name)}="${esc(attribute.value)}"`
					}

					inner = `${inner}>`

					for (let item = prologue.firstChildElement(child); item >= 0; item = prologue.nextSiblingElement(item)) {
						if (elementName(prologue, namespaces, item) !== "style:columns") inner += decodeUtf8(prologue.raw(item))
					}
				}
			}
		}

		const properties = `<style:section-properties${inner === "" ? ">" : inner}${columns}</style:section-properties>`
		const name = this.content.registry.element(
			`section\u0000${attributes}\u0000${properties}${rest}`,
			"Sect",
			made =>
				`<style:style${this.content.declarations} style:name="${esc(made)}" style:family="section"${attributes}>${properties}${rest}</style:style>`
		)
		const document = tree.document
		const { tag } = startTagWith(tree, node, "text:style-name", name)
		const patches = this.unitPatches.get(unit.index) ?? []

		patches.push({ start: document.start(node) + tree.shift, end: document.openEnd(node) + tree.shift, text: tag })
		this.unitPatches.set(unit.index, patches)

		return samePage
	}

	// The width (points) a table shows its grid at: the one its columns' rounded widths came from (each its share of
	// the width, Part 3 §20.338 style:rel-column-width), so the columns read back as they show.
	private tableWidth(
		tree: UnitTree,
		node: number,
		table: number,
		tDoc: XmlDocument = this.doc.tBody,
		scope: StyleScope = "content"
	): number {
		const grid: number[] = []
		const tblGrid = childNamed(tDoc, table, "tblGrid")

		for (let column = tblGrid < 0 ? -1 : tDoc.firstChildElement(tblGrid); column >= 0; column = tDoc.nextSiblingElement(column)) {
			grid.push(Number(tDoc.attribute(column, "w:w") ?? "0"))
		}

		const sum = grid.reduce((total, column) => total + column, 0)
		const columns: { absolute: number | undefined; relative: number | undefined }[] = []
		const document = tree.document
		const resolver = (this.resolver ??= new OdfStyleResolver(this.context.sheet))
		const collect = (container: number): void => {
			for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
				const name = elementName(document, tree.namespaces, child)

				if (name === "table:table-column") {
					const style = resolver
						.resolve("table-column", attributeNamed(tree, child, "table:style-name"), scope)
						.properties("table-column").attributes
					const info = {
						absolute: parseLength(style.get("style:column-width")),
						relative: parseRelativeLength(style.get("style:rel-column-width"))
					}
					const repeat = Math.max(1, Number(attributeNamed(tree, child, "table:number-columns-repeated") ?? "1") || 1)

					for (let k = 0; k < repeat && columns.length < grid.length; k++) columns.push(info)
				} else if (name === "table:table-columns" || name === "table:table-header-columns" || name === "table:table-column-group")
					collect(child)
			}
		}

		collect(node)

		while (columns.length < grid.length) columns.push({ absolute: undefined, relative: undefined })

		const weights = columns.every(column => column.relative !== undefined)
			? columns.map(column => column.relative ?? 0)
			: columns.some(column => (column.absolute ?? 0) > 0)
				? columns.map(column => column.absolute ?? 0)
				: columns.map(() => 1)
		const total = weights.reduce((sum, weight) => sum + weight, 0)
		let low = 0
		let high = Infinity

		grid.forEach((column, k) => {
			const share = (weights[k] ?? 0) / total

			// A column at the minimum width says nothing of the table's.
			if (share <= 0 || column <= MIN_GRID_COLUMN) return

			low = Math.max(low, (column - 0.5) / (20 * share))
			high = Math.min(high, (column + 0.5) / (20 * share))
		})

		return total > 0 && low < high ? (low + high) / 2 : sum / 20
	}

	// The drawings `elements` translated to as atoms, each known by the element it shows: in order where the elements
	// draw as many, else by name. The page-anchored frames `anchors` come before them and are no atoms (placeAnchors).
	private addDrawings(
		pool: AtomPool,
		document: XmlDocument,
		drawings: readonly number[],
		elements: readonly SourceElement[],
		anchors: readonly SourceElement[] = [],
		pooled = true,
		markup = (bytes: string, _drawing: number): string => bytes
	): void {
		const drawn = [...anchors, ...elements].flatMap(element =>
			drawnElements(element, this.asOne).map((own, _k, { length }) => ({
				own,
				from: element,
				atom: pooled && length === 1 && !anchors.includes(element) ? element : undefined
			}))
		)
		const first = drawings.length - elements.length
		const inOrder = drawn.length === drawings.length
		const oneEach = !inOrder && pooled && anchors.reduce((sum, anchor) => sum + drawnElements(anchor, this.asOne).length, 0) === first
		const nameOf = (drawing: number): string | undefined => document.attribute(descendant(document, drawing, "docPr"), "name")
		const sources = inOrder ? undefined : uniqueBy(drawn, ({ own }) => sourceAttribute(own.element, "draw:name"))
		const names = inOrder ? undefined : uniqueBy(drawings, nameOf)
		const missing = new Set(drawn)
		const shownBy = new Map<SourceElement, number[]>()
		const left: number[] = []

		drawings.forEach((drawing, k) => {
			const name = inOrder ? undefined : nameOf(drawing)
			const source = inOrder ? drawn[k] : name !== undefined && names?.get(name) === drawing ? sources?.get(name) : undefined
			const element = oneEach ? elements[k - first] : source?.atom
			const bytes = element === undefined ? "" : markup(decodeUtf8(element.document.raw(element.node)), drawing)
			const atom: Atom = {
				bytes,
				used: false,
				...(element === undefined || descendant(document, drawing, "txbxContent") < 0
					? {}
					: {
							facing: (rtl: boolean) =>
								this.facing(element, bytes, rtl, pool === this.context.atoms ? this.content : this.styles)
						})
			}

			if (element !== undefined) pool.add(drawingKey(document, drawing, this.doc.tRels, this.plan.translation), atom)

			if (source === undefined) left.push(drawing)
			else {
				missing.delete(source)
				shownBy.set(source.from, [...(shownBy.get(source.from) ?? []), drawing])
				this.learnSource(pool, atom, document, drawing, source.own)
			}

			const shown = source?.own.element ?? element

			if (shown !== undefined) this.addText(pool, document, drawing, shown, element === undefined ? undefined : atom)
		})

		// With a drawing of no known source, a group's may be more than those found.
		if (left.length === 0) {
			for (const [element, shown] of shownBy) {
				const own = groupIn(element)
				const id = drawingId(document, shown[0] ?? -1)

				if (own === undefined || id === undefined) continue

				let groups = this.sourceGroups.get(pool)

				if (groups === undefined) this.sourceGroups.set(pool, (groups = new Map()))

				groups.set(id, { own, document, drawings: shown, markup: bytes => markup(bytes, shown[0] ?? -1), used: false })
			}
		}

		const objects = [...missing].filter(({ own }) => holdsObject(own.element)).length

		// An equation left is one of them.
		if (objects > left.filter(drawing => document.localName(drawing) === "oMath").length) {
			for (const drawing of left) {
				const id = drawingId(document, drawing)

				if (id !== undefined && descendant(document, drawing, "txbxContent") < 0) this.unpaired.add(id)
			}
		}
	}

	// A text box's atom also by its shell (its key without the text), and what its text holds: its fields and its
	// drawings (a picture, a caption's frame), as atoms where the text box is one.
	private addText(pool: AtomPool, document: XmlDocument, drawing: number, source: SourceElement, atom: Atom | undefined): void {
		const content = descendant(document, drawing, "txbxContent")

		if (content < 0) return
		// (A shape's own text is written with the shape: OdfEmitter.textBox.)
		if (atom !== undefined && TEXT_BOX.test(atom.bytes))
			pool.add(drawingKey(document, drawing, this.doc.tRels, this.plan.translation, true), atom)

		const nested: number[] = []
		const fields: string[] = []
		const walk = (at: number): void => {
			for (let child = document.firstChildElement(at); child >= 0; child = document.nextSiblingElement(child)) {
				if (isDrawing(document.localName(child))) nested.push(child)
				else if (document.localName(child) === "fldSimple" && fieldAtom(document, child)) fields.push(fieldKey(document, child))
				else walk(child)
			}
		}
		const frames: SourceElement[] = []
		const sourceFields: { name: string; bytes: string }[] = []
		const sourceWalk = (at: number): void => {
			for (const node of elementsOf(source.document, at)) {
				const name = elementName(source.document, source.namespaces, node)

				if (name.startsWith("draw:") || name.startsWith("dr3d:")) frames.push({ ...source, node })
				else if (KEPT_FIELDS.has(name) || otherPage(source.document, source.namespaces, node, name))
					sourceFields.push({ name, bytes: decodeUtf8(source.document.raw(node)) })
				else if (name !== "text:page-number" && name !== "text:page-count") sourceWalk(node)
			}
		}

		walk(content)

		for (const node of elementsOf(source.document, source.node))
			if (elementName(source.document, source.namespaces, node) === "draw:text-box") sourceWalk(node)

		if (atom !== undefined) pairFields(fields, sourceFields, pool)

		this.addDrawings(pool, document, nested, frames, [], atom !== undefined)
	}

	private readonly frameStyles = new Map<string, string>()
	private readonly unitFrames = new Map<number, Replacement[]>()

	// The wrap a translated drawing shows, as ODF's style:wrap (Part 3 §20.400).
	private static wrapOf(document: XmlDocument, drawing: number): string | undefined {
		const anchor = descendant(document, drawing, "anchor")

		if (anchor < 0) return undefined

		for (let child = document.firstChildElement(anchor); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "wrapTopAndBottom") return "none"
			if (local === "wrapNone") return "run-through"
			if (local === "wrapSquare" || local === "wrapTight" || local === "wrapThrough") {
				const side = document.attribute(child, "wp:wrapText") ?? document.attribute(child, "wrapText") ?? "bothSides"

				return side === "left" ? "left" : side === "right" ? "right" : side === "largest" ? "biggest" : "parallel"
			}
		}

		return undefined
	}

	// Optimal wrapping (style:wrap="dynamic" or "biggest", Part 3 §20.400) takes the wider side of the page: where
	// the page setup changed, a frame keeps the side it shows through a style stating it. So does one written where the text
	// around it may be narrower (in a table's cell), the save not reading back with its own.
	private fixedFrameStyle(name: string | undefined, wrap: string | undefined): string | undefined {
		if (name === undefined || wrap === undefined) return undefined

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const resolved = this.resolver.resolve("graphic", name, "content")
		const mode = resolved.properties("graphic").attributes.get("style:wrap")

		if (mode !== "dynamic" && mode !== "biggest") return undefined

		if (!this.pageChanged && this.mode.plain !== true) {
			this.optional()

			return undefined
		}

		const key = `${name}\u0000${wrap}`
		const known = this.frameStyles.get(key)

		if (known !== undefined) return known

		const own = resolved.chain[resolved.chain.length - 1]
		const style = own !== undefined && !own.isDefault && own.name === name ? own : undefined
		let made: string

		if (style !== undefined && style.automatic) {
			// An automatic style cannot be a parent: copied, its wrap restated.
			const source = this.graphicStyle(this.content, name)

			if (source === undefined) return undefined

			const raw = decodeUtf8(source.document.raw(source.node))

			made = this.content.registry.element(`graphic\u0000${key}`, "fr", fresh => {
				const renamed = raw.replace(
					/(\sstyle:name=")[^"]*(")/u,
					(_match, lead: string, close: string) => `${lead}${esc(fresh)}${close}`
				)
				const restated = renamed.replace(/(\sstyle:wrap=")[^"]*(")/u, `$1${wrap}$2`)

				if (restated !== renamed) return restated

				if (/<style:graphic-properties\b/u.test(renamed))
					return renamed.replace(/<style:graphic-properties\b/u, `<style:graphic-properties style:wrap="${wrap}"`)

				const properties = `<style:graphic-properties style:wrap="${wrap}"/>`

				return renamed.endsWith("/>")
					? `${renamed.slice(0, -2)}>${properties}</style:style>`
					: renamed.replace(/(<\/[^>]+>)$/u, `${properties}$1`)
			})
		} else {
			made = this.content.registry.style(
				"graphic",
				"fr",
				` style:parent-style-name="${esc(name)}"`,
				`<style:graphic-properties style:wrap="${wrap}"/>`
			)
		}

		this.frameStyles.set(key, made)

		return made
	}

	// A frame's markup with the style that keeps its wrap, when it needs one.
	private fixedFrameMarkup(bytes: string, drawing: number): string {
		const open = /^<[^>]*>/u.exec(bytes)?.[0] ?? ""
		const name = /\s[A-Za-z0-9_.-]+:style-name="([^"]*)"/u.exec(open)?.[1]
		const fixed = this.fixedFrameStyle(name === undefined ? undefined : unescape(name), OdtWrite.wrapOf(this.doc.tBody, drawing))

		if (fixed === undefined) return bytes

		return (
			open.replace(
				/(\s[A-Za-z0-9_.-]+:style-name=")[^"]*(")/u,
				(_match, lead: string, close: string) => `${lead}${esc(fixed)}${close}`
			) + bytes.slice(open.length)
		)
	}

	// A source drawing's markup (`bytes`) where the text around it runs right to left or not: the shapes in it that take
	// their text's direction from around them state it where it was the other one (translator.ts story).
	private facing(source: SourceElement, bytes: string, rtl: boolean, stream: Stream): string {
		const mode = this.facingMode(source, rtl, stream)

		return mode === undefined ? bytes : this.restyledDrawings(source, new Map([["style:writing-mode", mode]]), stream)
	}

	// The writing mode around a source drawing, where the text around it now runs the other way.
	private facingMode(source: SourceElement, rtl: boolean, stream: Stream): "rl-tb" | "lr-tb" | undefined {
		const { document } = source
		const scope = stream === this.content ? "content" : "styles"
		const resolver = (this.resolver ??= new OdfStyleResolver(this.context.sheet))
		const own = (family: string, element: SourceElement, name: string): boolean | undefined =>
			modeRtl(resolver.resolve(family, sourceAttribute(element, name), scope).properties(family).attributes.get("style:writing-mode"))
		let was: boolean | undefined

		for (let node = document.parent(source.node); node > 0 && was === undefined; node = document.parent(node)) {
			const element = { ...source, node }
			const name = elementName(document, source.namespaces, node)

			if (name === "table:table-cell") was = own("table-cell", element, "table:style-name")
			else if (name === "table:table") was = own("table", element, "table:style-name")
			else if (name.startsWith("draw:") && name !== "draw:text-box") was = own("graphic", element, "draw:style-name")
		}

		was ??= this.plan.mapper.pageRtl

		return was === rtl ? undefined : was ? "rl-tb" : "lr-tb"
	}

	// A source drawing's markup, or a group's, each drawing in it stating those of `wanted` (graphic properties) its style
	// gives none of. `group`: what the group itself, which places its drawings, says otherwise: its draw:z-index, and
	// graphic properties its style gives none of, its position as they say.
	private restyledDrawings(
		source: SourceElement,
		wanted: ReadonlyMap<string, string>,
		stream: Stream,
		group?: { readonly zIndex: string | undefined; readonly placed: ReadonlyMap<string, string> }
	): string {
		const { document } = source
		const scope = stream === this.content ? "content" : "styles"
		const resolver = (this.resolver ??= new OdfStyleResolver(this.context.sheet))
		let outer = group
		// The style an element takes to state those of `properties` its own gives none of; undefined: it gives them all.
		const styled = (element: SourceElement, properties: ReadonlyMap<string, string>): string | undefined => {
			const styleName = sourceAttribute(element, "draw:style-name")
			const given = resolver.resolve("graphic", styleName, scope).properties("graphic").attributes
			const changes = new Map(
				[...properties].filter(([property, said]) => {
					const value = given.get(property)

					if (property === "style:horizontal-pos" || property === "style:vertical-pos") return value !== said

					return value === undefined || (property === "style:writing-mode" && modeRtl(value) === undefined)
				})
			)

			if (changes.size === 0) return undefined

			const markup = [...changes].map(([property, value]) => ` ${property}="${value}"`).join("")
			const style = styleName === undefined ? undefined : this.graphicStyle(stream, styleName)

			return style === undefined
				? stream.registry.style(
						"graphic",
						"fr",
						styleName === undefined ? "" : ` style:parent-style-name="${esc(styleName)}"`,
						`<style:graphic-properties${markup}/>`
					)
				: stream.registry.element(`graphic\u0000${styleName ?? ""}\u0000${markup}`, "fr", fresh =>
						changedStyle(style, fresh, changes, stream.declarations)
					)
		}
		const stated = (element: SourceElement): string => {
			const node = element.node
			const name = elementName(document, source.namespaces, node)

			if (name === "draw:g" && outer !== undefined) {
				const { zIndex, placed } = outer
				const style = styled(element, placed)
				const changes = new Map<string, string>([
					...(zIndex === undefined ? [] : [["draw:z-index", zIndex] as const]),
					...(style === undefined ? [] : [["draw:style-name", style] as const])
				])

				outer = undefined

				if (changes.size > 0) return changedGroup(element, changes, stated, stream.declarations)
			}

			if (name === "draw:g" || name === "draw:a") {
				let out = ""
				let at = document.start(node)

				for (const child of elementsOf(document, node)) {
					out += decodeUtf8(document.bytes, at, document.start(child)) + stated({ ...element, node: child })
					at = document.end(child)
				}

				return out + decodeUtf8(document.bytes, at, document.end(node))
			}

			const style = name.startsWith("draw:") ? styled(element, wanted) : undefined

			return style === undefined
				? decodeUtf8(document.raw(node))
				: changedFrame(element, new Map([["draw:style-name", style]]), undefined, stream.declarations)
		}

		return stated(source)
	}

	// A unit's frames (paired with the translation's drawings, as its atoms are) whose wrap needs a style of its own.
	private framePatches(unit: Unit): Replacement[] {
		if (!this.pageChanged) return []

		const known = this.unitFrames.get(unit.index)

		if (known !== undefined) return known

		const doc = this.doc
		const drawings: number[] = []

		for (let k = unit.origin.first; k < unit.origin.first + unit.origin.count; k++) {
			const walk = (node: number): void => {
				for (let child = doc.tBody.firstChildElement(node); child >= 0; child = doc.tBody.nextSiblingElement(child)) {
					if (isDrawing(doc.tBody.localName(child))) drawings.push(child)
					else walk(child)
				}
			}

			walk(doc.tBlocks[k] ?? -1)
		}

		const out: Replacement[] = []

		if (drawings.some(drawing => OdtWrite.wrapOf(doc.tBody, drawing) !== undefined)) {
			const tree = this.plan.tree(unit)
			const frames: number[] = []
			const walk = (node: number): void => {
				for (let child = tree.document.firstChildElement(node); child >= 0; child = tree.document.nextSiblingElement(child)) {
					const name = elementName(tree.document, tree.namespaces, child)

					if (name.startsWith("draw:") || name.startsWith("dr3d:")) frames.push(child)
					else walk(child)
				}
			}

			if (tree.node >= 0) walk(tree.document.documentElement())

			const inline = drawings.slice(Math.min(this.anchoredBefore(unit), drawings.length))

			if (inline.length === frames.length) {
				frames.forEach((frame, k) => {
					const drawing = inline[k] ?? -1
					const fixed = this.fixedFrameStyle(attributeNamed(tree, frame, "draw:style-name"), OdtWrite.wrapOf(doc.tBody, drawing))

					if (fixed === undefined) return

					out.push({
						start: tree.document.start(frame) + tree.shift,
						end: tree.document.openEnd(frame) + tree.shift,
						text: startTagWith(tree, frame, "draw:style-name", fixed).tag
					})
				})
			}
		}

		this.unitFrames.set(unit.index, out)

		return out
	}

	// The unit's frame patches inside one of its source elements.
	private framesWithin(tree: UnitTree, node: number, block: number): Replacement[] {
		if (!this.pageChanged) return []

		const index = this.doc.tIndex(block)
		const unit = this.unitOf(index)

		if (unit === undefined) return []

		const start = tree.document.start(node) + tree.shift
		const end = tree.document.end(node) + tree.shift

		return this.framePatches(unit).filter(patch => patch.start >= start && patch.end <= end)
	}

	// A kept unit's tables that follow the page, where the page setup changed.
	private fixedTables(unit: Unit): Replacement[] {
		const reduced = this.tableSpacing?.reduced

		if (!this.pageChanged && (reduced === undefined || reduced.size === 0)) return []

		const tables: number[] = []

		for (let k = 0; k < unit.origin.count; k++) {
			const block = this.doc.tBlocks[unit.origin.first + k] ?? -1

			if (this.doc.tBody.localName(block) === "tbl") tables.push(block)
		}

		if (tables.length === 0 || (!this.pageChanged && !tables.some(table => reduced?.has(table) === true))) return []

		// The unit's tables in their order (a section's translation may add blocks of its own).
		const tree = this.plan.tree(unit)
		const document = tree.document
		const nodes: number[] = []
		const flow = (at: number): void => {
			for (let child = document.firstChildElement(at); child >= 0; child = document.nextSiblingElement(child)) {
				const name = elementName(document, tree.namespaces, child)

				if (name === "table:table") nodes.push(child)
				else if (name === "text:section" || name === "text:list" || name === "text:list-item" || name === "text:list-header")
					flow(child)
			}
		}

		flow(document.documentElement())

		if (nodes.length !== tables.length)
			throw new OdtWriteRefusal("sections", "page setup of tables the writer cannot pair with their source")

		const out: Replacement[] = []

		tables.forEach((table, k) => {
			const fixed = this.fixedTable(tree, nodes[k] ?? -1, table)

			if (fixed !== undefined) out.push(fixed)

			appendAll(out, this.nestedTables(tree, nodes[k] ?? -1, table))
		})

		return out
	}

	// A source table whose width follows the page (table:align="margins" or style:rel-width, Part 3 §20.414,
	// §20.340) where the page setup changed: its start tag names a style of the widths it shows, which the edit keeps
	// as a WordprocessingML grid does.
	// `edited`: the edited table, which may start a master page (a section break before it, Part 3
	// style:master-page-name) and have other page breaks beside it (ownBreaks, `apart` as there).
	private fixedTable(
		tree: UnitTree,
		node: number,
		table: number,
		edited?: number,
		story: FixedStory = {
			tDoc: this.doc.tBody,
			scope: "content",
			stream: this.content
		},
		apart?: boolean
	): Replacement | undefined {
		const tDoc = story.tDoc
		const master = edited === undefined ? undefined : this.doc.masters.get(edited)
		const pageNumber = edited === undefined ? undefined : this.numberOf(edited, "table", attributeNamed(tree, node, "table:style-name"))

		// Space above or below the edit leaves less of than the table has (tableSpacing.ts).
		const spacing = tDoc === this.doc.tBody ? this.tableSpacing?.reduced.get(table) : undefined

		if (tDoc.localName(table) !== "tbl") return undefined

		const breaks = edited === undefined || tDoc !== this.doc.tBody ? undefined : this.ownBreaks(tree, node, table, edited, apart)
		const same = master === undefined && spacing === undefined && (breaks === undefined || breaks.size === 0)

		if (!this.pageChanged && same) return undefined

		const name = attributeNamed(tree, node, "table:style-name")

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const resolved = this.resolver.resolve("table", name, story.scope)
		const properties = resolved.properties("table")
		const align = properties.attributes.get("table:align") ?? "margins"
		const follows = this.pageChanged && this.followsPage(tree, node, story.scope)

		if (!follows && same) return undefined

		let children = ""

		for (const item of properties.children) {
			const markup = elementMarkup(item)

			if (markup === undefined) throw new OdtWriteRefusal("sections", `restyling a table with ${item.name}`)

			children += markup
		}

		const own = resolved.chain[resolved.chain.length - 1]
		const style = own !== undefined && !own.isDefault && own.name === name ? own : undefined
		let attributes = ""

		for (const [key, value] of style?.attributes ?? []) {
			if (key === "style:master-page-name" && master !== undefined) continue
			if (key !== "style:name" && key !== "style:family" && key !== "style:parent-style-name" && key !== "style:display-name")
				attributes += ` ${key}="${esc(value)}"`
		}

		const parent = style === undefined ? undefined : style.automatic ? style.parent : style.name

		if (parent !== undefined) attributes += ` style:parent-style-name="${esc(parent)}"`
		if (master !== undefined) attributes += ` style:master-page-name="${esc(master)}"`

		let props = ""

		for (const [key, value] of breaks === undefined ? properties.attributes : withoutBreak(properties.attributes, breaks)) {
			if (key === "style:page-number" && pageNumber !== undefined) continue
			if (key === "fo:break-before" && master !== undefined && edited !== undefined && !breaksPageBefore(this.doc.eBody, edited))
				continue
			if (spacing !== undefined && (key === "fo:margin-top" || key === "fo:margin-bottom"))
				props += ` ${key}="${(key === "fo:margin-top" ? spacing.top : spacing.bottom) / 20}pt"`
			else if (!follows || (key !== "style:rel-width" && key !== "style:width" && key !== "table:align"))
				props += ` ${key}="${esc(value)}"`
		}

		if (pageNumber !== undefined) props += ` style:page-number="${esc(pageNumber)}"`

		for (const [key, value] of breaks ?? []) props += ` ${key}="${value}"`

		if (follows) {
			props += ` style:width="${Math.round(this.tableWidth(tree, node, table, tDoc, story.scope) * 1_000_000) / 1_000_000}pt" table:align="${align === "margins" ? "left" : align}"`
		}

		const fixed = story.stream.registry.style(
			"table",
			"Table",
			attributes,
			`<style:table-properties${props}${children === "" ? "/>" : `>${children}</style:table-properties>`}`
		)
		const document = tree.document
		const { tag } = startTagWith(tree, node, "table:style-name", fixed)

		return { start: document.start(node) + tree.shift, end: document.openEnd(node) + tree.shift, text: tag }
	}

	// Whether a source table's width follows the page: its own the space it stands in, and each table's around it too.
	private followsPage(tree: UnitTree, table: number, scope: StyleScope = "content"): boolean {
		const resolver = (this.resolver ??= new OdfStyleResolver(this.context.sheet))

		for (let at = table; at >= 0; at = tree.document.parent(at)) {
			if (elementName(tree.document, tree.namespaces, at) !== "table:table") continue

			const { attributes } = resolver.resolve("table", attributeNamed(tree, at, "table:style-name"), scope).properties("table")

			if ((attributes.get("table:align") ?? "margins") !== "margins" && !attributes.has("style:rel-width")) return false
		}

		return true
	}

	// The tables in the cells of what stays as it is (a table, row, cell or nested table: `node`, translated as `t`), each
	// of the widths it shows where the page setup changed (fixedTable).
	private nestedTables(tree: UnitTree, node: number, t: number, story?: FixedStory): Replacement[] {
		if (!this.pageChanged || indexOf(tree.document.raw(node), TABLE, 1) < 0) return []

		const tDoc = story?.tDoc ?? this.doc.tBody
		const sources: number[] = []
		const tables: number[] = []
		const inElement = (container: number): void => {
			for (const child of elementsOf(tree.document, container)) {
				const name = elementName(tree.document, tree.namespaces, child)

				if (name === "table:table") sources.push(child)
				else if (name !== "text:p" && name !== "text:h" && name !== "table:covered-table-cell") inElement(child)
			}
		}
		const inTranslation = (container: number): void => {
			for (const child of elementsOf(tDoc, container)) {
				if (tDoc.localName(child) === "tbl") tables.push(child)
				else if (tDoc.localName(child) !== "p") inTranslation(child)
			}
		}

		inElement(node)
		inTranslation(t)

		if (sources.length !== tables.length) return []

		return sources.flatMap((source, k) => {
			const fixed = this.fixedTable(tree, source, tables[k] ?? -1, undefined, story)

			return [...(fixed === undefined ? [] : [fixed]), ...this.nestedTables(tree, source, tables[k] ?? -1, story)]
		})
	}

	private replaceTable(
		tDoc: XmlDocument,
		t: number,
		eDoc: XmlDocument,
		e: number,
		tree: UnitTree,
		node: number
	): Replacement[] | undefined {
		const rows = this.tableRows(tDoc, t, eDoc, e, tree, node)

		for (;;) {
			const step = rows.next()

			if (step.done === true) return step.value
		}
	}

	// The first paragraph of the body's table written now, whose page break is its table's; -1 for none.
	private broken = -1;

	// A table whose grid and properties stayed: rows kept, removed, rewritten in their cells or written anew, a row at a
	// time.
	private *tableRows(
		tDoc: XmlDocument,
		t: number,
		eDoc: XmlDocument,
		e: number,
		tree: UnitTree,
		node: number
	): Generator<void, Replacement[] | undefined> {
		const tblPr = (document: XmlDocument, table: number): string => {
			let out = ""

			for (let child = document.firstChildElement(table); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				if (local === "tblPr" || local === "tblGrid") out += decodeUtf8(document.raw(child))
			}

			return out
		}

		if (tblPr(tDoc, t) !== tblPr(eDoc, e)) return undefined

		this.writingAt = tree.document.start(node) + tree.shift

		const sourceRows = sourceRowsOf(tree, node)
		const tRows = rowsOf(tDoc, t)
		const eRows = rowsOf(eDoc, e)

		if (sourceRows.reduce((sum, row) => sum + row.repeat, 0) !== tRows.length) return undefined

		// Each translated row's source row.
		const rowOf: number[] = []

		sourceRows.forEach((row, index) => {
			for (let copy = 0; copy < row.repeat; copy++) rowOf.push(index)
		})

		// Styles of the source's rows and cells, by the properties the translator gave them, a cell's with the background its
		// row has, which it shows too (read for the first row written anew).
		const rowProps = (tr: number): string => {
			const trPr = childNamed(tDoc, tr, "trPr")

			return trPr < 0 ? "" : canonicalElement(tDoc, trPr)
		}
		const rowStyles = new Map<string, string | undefined>()
		const cellStyles = new Map<number, Map<number, { readonly key: string; readonly style: string | undefined }>>()
		const cellKeys = new Set<string>()
		const readStyles = (): void => {
			tRows.forEach((tr, index) => {
				const source = sourceRows[rowOf[index] ?? -1]

				if (source === undefined) return

				const style = attributeNamed(tree, source.node, "table:style-name")
				const background = this.emitter.rowBackground(style)

				rowStyles.set(rowProps(tr), style)

				const rtl = rowRtl(tDoc, tr, this.context.chains)
				const cells = cellsOf(tDoc, tr)
				const columns = cellColumns(tDoc, cells)
				const looks = new Map<number, { readonly key: string; readonly style: string | undefined }>()

				for (const { tc, cell } of sourceCellsOf(tDoc, tr, tree, source.node)) {
					// A cell of another direction than its table's reads as others of its look do not.
					if (cell.covered || (this.styleRtl(cell.style) ?? rtl) !== rtl) continue

					const key = `${cellLook(tDoc, tc)}${background ?? ""}`

					cellKeys.add(key)
					looks.set(columns[cells.indexOf(tc)] ?? 0, { key, style: cell.style })
				}

				cellStyles.set(index, looks)
			})
		}

		// The style of the nearest source cell with that look, of its column first.
		const cellStyleNear = (key: string, row: number, column: number): string | undefined => {
			for (let away = 0; cellKeys.has(key) && away < tRows.length; away++)
				for (const at of [row - away, row + away]) {
					const looks = cellStyles.get(at)
					const own = looks?.get(column)
					const found = own?.key === key ? own : [...(looks?.values() ?? [])].find(look => look.key === key)

					if (found !== undefined) return this.textCellStyle(found.style) ?? ""
				}

			return undefined
		}

		const partners = this.pairRows(tDoc, tRows, eDoc, eRows, index => sourceRows[rowOf[index] ?? -1]?.repeat ?? 1)

		if (partners === undefined) return undefined

		// The page break before a table shows in its first paragraph, and so do the page-anchored frames before it, its
		// element saying nothing of either: written with them where another paragraph now comes first. A table that breaks no
		// page any more starts no page style.
		const top = !this.mode.prove && tDoc === this.doc.tBody && this.doc.tIndex(t) >= 0
		if (top) this.broken = breaksPageBefore(tDoc, t) || this.anchoredTables.has(t) ? firstParagraph(tDoc, t) : -1

		// Also the first of a table in its first cell.
		const broken = tDoc === this.doc.tBody ? this.broken : -1

		if (top && !this.doc.masters.has(e) && this.startsPage(tree, node)) {
			const master = this.styleMaster("table", attributeNamed(tree, node, "table:style-name"))
			const now = this.masterNow(e, master)

			if (!this.startsPageStyle(e)) this.doc.masters.set(e, "")
			// The document's first block starts a page style whatever it says: it goes on naming its own, without the break.
			else if (now !== master || (breaksPageBefore(tDoc, t) && !breaksPageBefore(eDoc, e))) this.doc.masters.set(e, now)
		}

		if (broken >= 0) partners.partners.forEach((source, index) => source === 0 && index > 0 && (partners.kept[index] = 0))

		// A formula names the cells it did where rows came or went, or keeps its value alone.
		const went = rowPlaces(partners)
		const columns =
			this.mode.prove || indexOf(tree.document.raw(node), FORMULA, 0) < 0
				? undefined
				: tableColumns(tDoc, t, eDoc, e, tRows, eRows, went.to)
		const moved = went.row !== undefined || columns !== undefined
		const name = tableName(tree, node)
		const formula = (source: string): string | undefined =>
			moved ? shiftedFormula(source, name, columns?.moved, went.row, went.span) : source
		const columnsOf = (row: number): Map<number, number> => {
			const columns = new Map<number, number>()
			let column = 0

			for (let tc = eDoc.firstChildElement(row); tc >= 0; tc = eDoc.nextSiblingElement(tc)) {
				if (eDoc.localName(tc) !== "tc") continue

				columns.set(column, tc)

				const tcPr = childNamed(eDoc, tc, "tcPr")
				const span = tcPr < 0 ? 1 : Number(eDoc.attribute(childNamed(eDoc, tcPr, "gridSpan"), "w:val") ?? "1") || 1

				column += span
			}

			return columns
		}
		const below =
			(index: number) =>
			(column: number): number => {
				let rows = 1

				for (let next = index + 1; next < eRows.length; next++) {
					const tc = columnsOf(eRows[next] ?? -1).get(column)
					const tcPr = tc === undefined ? -1 : childNamed(eDoc, tc, "tcPr")
					const merge = tcPr < 0 ? -1 : childNamed(eDoc, tcPr, "vMerge")

					if (merge < 0 || (eDoc.attribute(merge, "w:val") ?? "continue") === "restart") break

					rows++
				}

				return rows
			}
		const pair = new TablePair(
			tree,
			rowOf.map(row => sourceRows[row]?.node ?? -1),
			{ document: tDoc, rows: tRows },
			{ document: eDoc, rows: eRows },
			partners.to
		)

		this.setTablePair(eDoc, e, pair)

		const rowMarkup = (index: number, source: number): string => {
			const row = source < 0 ? undefined : sourceRows[rowOf[source] ?? -1]?.node

			// What the source row's cells hold besides their text stays with the cells that keep theirs.
			if (row !== undefined) {
				const values = cellsOf(tDoc, tRows[source] ?? -1).length === cellsOf(eDoc, eRows[index] ?? -1).length

				this.carryCells(tDoc, eDoc, pair, source, values ? formula : undefined)
				this.listsGone(tree, row)
			}

			if (rowStyles.size === 0) readStyles()

			const near = pair.sourceRow(index, true)

			const markup = this.emitter.row(
				eDoc,
				eRows[index] ?? -1,
				{
					row: trPr => {
						if (rowProps(tRows[near] ?? -1) === trPr)
							return attributeNamed(tree, pair.elements[near] ?? -1, "table:style-name") ?? ""

						return rowStyles.has(trPr) ? (rowStyles.get(trPr) ?? "") : undefined
					},
					cell: (look, background, column) => cellStyleNear(`${look}${background ?? ""}`, near, column)
				},
				below(index)
			)

			this.written++

			// A style lookup that found the default (no style name) wrote an empty one.
			return markup.replace(/ table:style-name=""/gu, "")
		}
		const rows = {
			sources: sourceRows,
			rowOf,
			...partners,
			headers: eRows.map(row => isHeaderRow(eDoc, row))
		}
		// Header rows in the table:table-header-rows the source has, else in one put where they now end.
		const places = placeRows(tree, rows, false) ?? placeRows(tree, rows, true)

		if (places === undefined) return undefined

		const out: Replacement[] = places.replacements.map(({ start, end, text }) => ({
			start: start + tree.shift,
			end: end + tree.shift,
			text
		}))
		// Source cells holding a value whose text the edit changed, and what is put in those without a content element.
		const retyped = new Set<number>()
		const contents = new Map<number, string>()
		const inPlace = new Set<number>()
		const stays = new Set([...partners.partners].map(source => rowOf[source] ?? -1))

		sourceRows.forEach((row, index) => {
			if (!stays.has(index)) this.listsGone(tree, row.node)
		})

		for (const [index, er] of eRows.entries()) {
			const place = places.rows[index]

			if (place === undefined) continue

			yield

			const start = place.start + tree.shift
			const end = place.end + tree.shift
			const source = partners.partners[index] ?? -1

			const row = sourceRows[rowOf[source] ?? -1]

			if (partners.kept[index] === 1) {
				inPlace.add(index)

				if (row?.repeat === 1) {
					appendAll(out, this.keptRowLists(tDoc, tRows[source] ?? -1, eDoc, er, tree, row.node))
					appendAll(out, this.nestedTables(tree, row.node, tRows[source] ?? -1))
				}

				continue
			}

			this.writingAt = start

			try {
				const replaced =
					place.end === place.start
						? undefined
						: this.replaceRow(
								tDoc,
								tRows[source] ?? -1,
								eDoc,
								er,
								tree,
								sourceRows[rowOf[source] ?? -1]?.node ?? -1,
								retyped,
								contents,
								broken < 0 ? undefined : { from: broken, first: firstParagraph(eDoc, e) }
							)

				if (replaced === undefined)
					out.push({
						start,
						end,
						text: `${place.before}${rowMarkup(index, source < 0 ? (partners.moved[index] ?? -1) : source)}${place.after}`
					})
				else {
					inPlace.add(index)
					appendAll(out, replaced)
				}
			} catch (error) {
				this.lockCells(error, tDoc, tRows[source] ?? -1)
			}
		}

		// Rows kept in their elements whose cells start a vertical merge that rows inserted or removed below made longer
		// or shorter: the cells' table:number-rows-spanned (Part 3 §19.682) as the merge now is. A cell typed into holds
		// text, no value any more.
		for (const index of inPlace) {
			const source = sourceRows[rowOf[partners.partners[index] ?? -1] ?? -1]

			if (source === undefined || source.repeat !== 1) continue

			const cells = sourceCells(tree, source.node)
			let column = 0
			let k = 0

			for (let tc = eDoc.firstChildElement(eRows[index] ?? -1); tc >= 0; tc = eDoc.nextSiblingElement(tc)) {
				if (eDoc.localName(tc) !== "tc") continue

				const tcPr = childNamed(eDoc, tc, "tcPr")
				const merge = tcPr < 0 ? -1 : childNamed(eDoc, tcPr, "vMerge")
				const restart = merge >= 0 && eDoc.attribute(merge, "w:val") === "restart"
				const at = column

				column += tcPr < 0 ? 1 : Number(eDoc.attribute(childNamed(eDoc, tcPr, "gridSpan"), "w:val") ?? "1") || 1

				if (merge >= 0 && !restart) continue

				const cell = cells[k++]

				if (cell === undefined || cell.covered) continue

				const want = restart ? below(index)(at) : 1
				const has = Number(attributeNamed(tree, cell.node, "table:number-rows-spanned") ?? "1") || 1

				const content = contents.get(cell.node)
				const computed = !moved ? undefined : attributeNamed(tree, cell.node, "table:formula")
				const changes = new Map<string, string | undefined>()

				if (want !== has) changes.set("table:number-rows-spanned", want === 1 ? undefined : String(want))
				if (computed !== undefined && formula(computed) !== computed) changes.set("table:formula", formula(computed))
				if (changes.size === 0 && !retyped.has(cell.node) && content === undefined) continue

				const tag = this.cellTag(tree, cell.node, changes, retyped.has(cell.node))

				out.push(
					content === undefined
						? tag
						: { ...tag, text: `${tag.text.replace(/\s*\/>$/u, ">")}${content}</${tree.document.name(cell.node)}>` }
				)
			}
		}

		const fixed = this.fixedTable(tree, node, t, e)

		if (fixed !== undefined) out.push(fixed)

		return out
	}

	// Gate 1: the paragraphs of cells (in `node`) the writer refuses, locked on their own, the table around them kept.
	// Any other write's refusal is the save's.
	private lockCells(error: unknown, tDoc: XmlDocument, node: number): void {
		if (!this.mode.prove || !(error instanceof OdtWriteRefusal) || tDoc !== this.doc.tBody) throw error

		for (const paragraph of paragraphsIn(tDoc, node)) this.failedParagraphs.set(paragraph, error.message)
	}

	// For each edited row the translated row it is written from (-1: a new one), in order, and whether it is that row
	// unchanged. Rows alike pair; the changed ones between them pair by how alike their cells are, the rest are new.
	// `moved`: the source row of a new one the edit moved past others; `to`: where each translated row went. `repeat`: how
	// often a translated row's source row repeats, whose copies stay together or go together: undefined where the edit
	// parted them. Gate 1 (`mode.prove`) keeps no row, so each is written and read back.
	private pairRows(
		tDoc: XmlDocument,
		tRows: readonly number[],
		eDoc: XmlDocument,
		eRows: readonly number[],
		repeat: (index: number) => number
	): (MovedRows & { readonly kept: Uint8Array }) | undefined {
		const partners = new Int32Array(eRows.length).fill(-1)
		const kept = new Uint8Array(eRows.length)
		const tKeys = tRows.map(row => rowKey(tDoc, row))
		const eKeys = eRows.map((row, index) =>
			!this.mode.prove && eDoc === this.doc.eBody && this.touchesDirty(row) ? `dirty${index}` : rowKey(eDoc, row)
		)
		const match = matchBlocks(tKeys, eKeys)

		if (this.mode.prove) {
			// The rows are the same on both sides.
			for (let index = 0; index < eRows.length; index++) {
				partners[index] = index
				kept[index] = repeat(index) > 1 ? 1 : 0
			}

			return { partners, kept, moved: new Int32Array(eRows.length).fill(-1), to: partners, added: [] }
		}

		const texts = (document: XmlDocument, rows: readonly number[]) => remembered(index => mergedTexts(document, rows[index] ?? -1))
		const tTexts = texts(tDoc, tRows)
		const eTexts = texts(eDoc, eRows)
		let tFrom = 0
		let eFrom = 0

		for (let t = 0; t <= tRows.length; t++) {
			const e = t < tRows.length ? (match[t] ?? -1) : eRows.length

			if (e < 0) continue

			pairLike(t - tFrom, e - eFrom, (removed, added) => {
				const was = tTexts(tFrom + removed)
				const now = eTexts(eFrom + added)

				// Cells joined or split.
				if (was.length !== now.length) {
					const score = cellsAlike(shownOf(was), shownOf(now))

					return score === 0 ? undefined : score
				}

				const sums = { alone: 0, merged: 0 }
				const counts = { alone: 0, merged: 0 }

				// (Cells empty in both say nothing.)
				was.forEach(({ text, merged }, k) => {
					const other = now[k] ?? { text: "", merged: false }

					if (!showsText(text) && !showsText(other.text)) return

					const kind = merged || other.merged ? "merged" : "alone"

					counts[kind]++
					sums[kind] += likeness(text, other.text)
				})

				return counts.alone > 0 ? sums.alone / counts.alone : counts.merged > 0 ? sums.merged / counts.merged : 1
			}).forEach((added, removed) => {
				if (added >= 0) partners[eFrom + added] = tFrom + removed
			})

			if (t < tRows.length) {
				partners[e] = t
				kept[e] = 1
			}

			tFrom = t + 1
			eFrom = e + 1
		}

		// A repeated row's copies: all kept, one after another, or none.
		for (let index = 0; index < tRows.length; index += repeat(index)) {
			const copies = repeat(index)

			if (copies === 1) continue

			const first = match[index] ?? -1

			for (let copy = 0; copy < copies; copy++) if ((match[index + copy] ?? -1) !== (first < 0 ? -1 : first + copy)) return undefined
		}

		return {
			...movedRows(partners, rowKeys(tRows.length, tTexts, tKeys), rowKeys(eRows.length, eTexts, eKeys)),
			kept
		}
	}

	// A source paragraph's start tag naming a style that is its own with master page `master` ("" for none, Part 3
	// §19.501); undefined where its style is not one the writer restates.
	private restyledStart(
		tree: UnitTree,
		node: number,
		master: string | undefined,
		breaks: ReadonlyMap<string, string>,
		pageNumber?: string
	): Replacement | undefined {
		const document = tree.document
		const name = attributeNamed(tree, node, "text:style-name")
		const style = name === undefined ? undefined : this.plan.sheet.style("paragraph", name, "content")
		let attributes: string
		const added = [...breaks, ...(pageNumber === undefined ? [] : [["style:page-number", pageNumber] as const])]
		let properties =
			added.length === 0 ? "" : `<style:paragraph-properties${added.map(([key, value]) => ` ${key}="${esc(value)}"`).join("")}/>`

		if (style === undefined) {
			const parent = this.plan.mapper.defaultParagraphStyle

			attributes = parent === undefined ? "" : ` style:parent-style-name="${esc(parent)}"`
		} else if (style.automatic) {
			const own = style.properties.get("paragraph")
			const form = writtenForm(
				added.length === 0
					? style
					: {
							...style,
							properties: new Map([
								...style.properties,
								[
									"paragraph",
									{
										attributes: new Map([...withoutBreak(oneBreak(own?.attributes ?? new Map()), breaks), ...added]),
										children: own?.children ?? []
									}
								]
							])
						},
				// As the style itself is written now (restyledAutomatic).
				this.movedAutomaticTabs(this.plan.mapper.paragraph(style.name, "content"))
			)

			if (form === undefined) return undefined

			attributes = master === undefined ? form.attributes : form.attributes.replace(/\sstyle:master-page-name="[^"]*"/u, "")
			properties = form.properties
		} else {
			attributes = ` style:parent-style-name="${esc(style.name)}"`
		}

		// None: said so where a style it comes from names one.
		const parent = style?.automatic === true ? style.parent : style?.name

		if (master !== undefined && (master !== "" || this.styleMaster("paragraph", parent) !== ""))
			attributes = sortedAttributesOf(`${attributes} style:master-page-name="${esc(master)}"`)

		const fixed = this.content.registry.style("paragraph", "P", attributes, properties)
		const { open, tag } = startTagWith(tree, node, "text:style-name", fixed)
		const start = document.start(node) + tree.shift

		return { start, end: start + encodeUtf8(open).length, text: tag }
	}

	// A source cell's start tag with `changes` to its attributes (undefined: taken out), and, `retyped`, as a cell of
	// text: its value and formula gone, on a style without a number format (LibreOffice shows a value over the text
	// beside it, and saves 0 for text in a cell of a number format).
	private cellTag(tree: UnitTree, cell: number, changes: Map<string, string | undefined>, retyped: boolean): Replacement {
		const document = tree.document
		const open = decodeUtf8(document.raw(cell).subarray(0, document.openEnd(cell) - document.start(cell)))

		if (retyped) {
			for (const attribute of document.attributes(cell)) {
				const canonical = canonicalAttribute(tree.namespaces, cell, attribute.name)

				if (isCellValue(canonical)) changes.set(canonical, undefined)
				else if (canonical === "table:style-name") changes.set(canonical, this.textCellStyle(attribute.value))
			}

			changes.set("office:value-type", "string")
		}

		const start = document.start(cell) + tree.shift

		return { start, end: start + encodeUtf8(open).length, text: startTagOf(tree, cell, open, changes) }
	}

	private readonly textCellStyles = new Map<string, string | undefined>()

	// A cell style for text: the style itself, or one of its look without the number format it names or inherits.
	private textCellStyle(name: string | undefined): string | undefined {
		if (name === undefined || name === "") return name
		if (this.textCellStyles.has(name)) return this.textCellStyles.get(name)

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const resolved = this.resolver.resolve("table-cell", name, "content")
		const formatted = resolved.chain.filter(style => (style.attributes.get("style:data-style-name") ?? "") !== "")
		const own = resolved.chain[resolved.chain.length - 1]
		let made: string | undefined = name

		if (formatted.length > 0 && own !== undefined) {
			// Its own format alone goes; an inherited one goes with the parent, whose properties it then states.
			const alone = formatted.length === 1 && formatted[0] === own
			let attributes = ""
			let properties = ""

			for (const [key, value] of own.attributes) {
				if (key === "style:name" || key === "style:family" || key === "style:display-name" || key === "style:data-style-name")
					continue
				if (key === "style:parent-style-name" && !alone) continue

				attributes += ` ${key}="${esc(value)}"`
			}

			for (const kind of ["table-cell", "paragraph", "text"]) {
				const stated = alone ? own.properties.get(kind) : resolved.properties(kind)

				if (stated !== undefined) properties += propertiesMarkup(kind, stated)
			}

			made = this.content.registry.style("table-cell", "TableCell", sortedAttributesOf(attributes), properties)
		}

		this.textCellStyles.set(name, made)

		return made
	}

	// The source cells of cells written anew, and tables' names, by part.
	private readonly cellSources = new Map<XmlDocument, Map<number, CellSource>>()
	private readonly tableNames = new Map<XmlDocument, Map<number, string>>()
	// The source tables those written anew, or with rows written anew, are.
	private readonly tablePairs = new Map<XmlDocument, Map<number, TablePair | undefined>>()

	private setTablePair(eDoc: XmlDocument, e: number, pair: TablePair | undefined): void {
		const pairs = this.tablePairs.get(eDoc) ?? new Map<number, TablePair | undefined>()

		pairs.set(e, pair)
		this.tablePairs.set(eDoc, pairs)
	}

	private sourceCellOf(document: XmlDocument, cell: number): CellSource | undefined {
		const table = document.parent(document.parent(cell))

		if (document === this.doc.eBody && this.doc.eIndex(table) >= 0 && this.tablePairs.get(document)?.has(table) !== true)
			this.carryMoved(table)

		return this.cellSources.get(document)?.get(cell)
	}

	// Top-level tables by the text of each of their cells, before and after the edit.
	private shownIn:
		| { readonly was: ReadonlyMap<string, readonly number[]>; readonly now: ReadonlyMap<string, readonly number[]> }
		| undefined = undefined

	// A new table of the body that cells of a source one went to (a split one's other half): they keep their styles.
	private carryMoved(e: number): void {
		const { tBody, eBody, tBlocks, eBlocks } = this.doc

		this.setTablePair(eBody, e, undefined)
		this.shownIn ??= { was: tablesByText(tBody, tBlocks), now: tablesByText(eBody, eBlocks) }

		const { was, now } = this.shownIn
		const counts = new Map<number, number>()
		const texts = rowsOf(eBody, e)
			.flatMap(row => cellsOf(eBody, row).map(cell => cellText(eBody, cell)))
			.filter(showsText)

		for (const text of texts) {
			const tables = was.get(text) ?? []

			// (A cell there are more of now is a copy.)
			if (tables.length < (now.get(text)?.length ?? 0)) continue

			for (const table of new Set(tables)) counts.set(table, (counts.get(table) ?? 0) + 1)
		}

		const [t, count] = [...counts].reduce((best, item) => (item[1] > best[1] ? item : best), [-1, 0])

		if (count * 2 < texts.length) return

		const index = this.doc.tIndex(t)
		const unit =
			index < 0 ? undefined : this.plan.units.find(({ origin }) => index >= origin.first && index < origin.first + origin.count)
		const tree = unit === undefined ? undefined : this.plan.tree(unit)
		const node = tree?.emitters?.[index - (unit?.origin.first ?? 0)]

		if (tree !== undefined && node !== undefined && elementName(tree.document, tree.namespaces, node) === "table:table")
			this.carryRows(tBody, t, eBody, e, tree, node, false)
	}

	// The double line of the source table nearest to a cell's `side` that reads as `reading`: the translation tells lines of
	// one width apart no further.
	private lineNear(document: XmlDocument, cell: number, side: string, reading: string): StatedLine | undefined {
		const tr = document.parent(cell)
		const pair = this.tablePairs.get(document)?.get(document.parent(tr))

		if (pair === undefined) return undefined

		pair.lines ??= this.linesOf(pair)

		const edited = pair.rowOf(tr)
		const column = pair.editedCells(edited).find(item => item.tc === cell)?.column ?? 0

		return pair.lineAt(reading, side, pair.sourceRow(edited), column)
	}

	private linesOf(pair: TablePair): Map<string, PlacedLine[]> {
		const out = new Map<string, PlacedLine[]>()

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		for (let row = 0; row < pair.elements.length; row++) {
			const cells = pair.sourceCells(row)
			let k = 0

			for (const cell of sourceCells(pair.tree, pair.elements[row] ?? -1)) {
				while (cells[k]?.covered === true) k++

				const column = cells[k++]?.column ?? 0
				const own = this.resolver.resolve("table-cell", cell.style, "content").properties("table-cell").attributes

				for (const side of ["top", "left", "bottom", "right"]) {
					const line = statedLine(own, side)

					if (line?.reading.startsWith("double ") !== true) continue

					const placed = { ...line, row, column, side }

					for (const key of [line.reading, sideOf(line.reading, side)]) {
						const known = out.get(key)

						if (known === undefined) out.set(key, [placed])
						else known.push(placed)
					}
				}
			}
		}

		return out
	}

	// The cells of a source row (`pair`) written anew, by their columns: what they hold besides their text, where an edited
	// cell is one. `formula`: the formula to write for a source one (undefined: their style alone is carried).
	private carryCells(
		tDoc: XmlDocument,
		eDoc: XmlDocument,
		pair: TablePair,
		row: number,
		formula: ((source: string) => string | undefined) | undefined
	): void {
		const { tree } = pair
		const sources = (at: number): Map<number, SourceCell> =>
			new Map(sourceCellsOf(tDoc, pair.tRowAt(at), tree, pair.elements[at] ?? -1).map(({ tc, cell }) => [tc, cell]))
		const own = sources(row)

		for (const cell of pair.sourceCells(row)) {
			const now = pair.placeOf(row, cell)

			if (now === undefined || now.covered) continue

			let source = own.get(cell.tc)
			let from = cell

			if (cell.covered) {
				// The merge's first row went: its cell is this row's now.
				let at = row

				while (at > 0 && from.covered) from = pair.sourceCells(--at).find(item => item.column === cell.column) ?? from

				if (from.text === "" || from.text !== now.text) continue

				source = sources(at).get(from.tc)
			}

			if (source === undefined) continue

			this.carryTables(tDoc, from.tc, eDoc, now.tc, tree, source.node)
			this.carryLists(tDoc, from.tc, eDoc, now.tc, tree, source.node)

			if (from !== cell || pair.isSame(row, cell, now)) this.carryCell(tDoc, from, eDoc, now, tree, source, formula)
		}
	}

	// The directions source cells' styles give their paragraphs, by the edited cells that keep them (EmitContext.cellRtl).
	private readonly cellModes = new Map<XmlDocument, Map<number, boolean>>()

	private keepMode(eDoc: XmlDocument, ec: number, style: string | undefined): void {
		const rtl = this.styleRtl(style)

		if (rtl === undefined) return

		const modes = this.cellModes.get(eDoc) ?? new Map<number, boolean>()

		modes.set(ec, rtl)
		this.cellModes.set(eDoc, modes)
	}

	// The direction a source cell's style gives its paragraphs (vertical lines, tb-rl, are the edit's to say).
	private styleRtl(style: string | undefined): boolean | undefined {
		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const mode = this.resolver.resolve("table-cell", style, "content").properties("table-cell").attributes.get("style:writing-mode")

		return mode === "tb-rl" ? undefined : modeRtl(mode)
	}

	private carryCell(
		tDoc: XmlDocument,
		from: PairedCell,
		eDoc: XmlDocument,
		now: PairedCell,
		tree: UnitTree,
		cell: SourceCell,
		formula: ((source: string) => string | undefined) | undefined
	): void {
		const tc = from.tc
		const ec = now.tc
		const attributes = formula !== undefined && from.text === now.text ? valueMarkup(tree, cell.element, formula) : ""

		if (attributes === "" || attributes === ' office:value-type="string"') {
			this.setCellSource(eDoc, ec, { attributes: undefined, style: cell.style, dataStyle: undefined, document: tDoc, cell: tc })

			return
		}

		this.resolver ??= new OdfStyleResolver(this.context.sheet)

		const chain = this.resolver.resolve("table-cell", cell.style, "content").chain
		let dataStyle: string | undefined

		for (const style of chain) dataStyle = style.attributes.get("style:data-style-name") ?? dataStyle

		this.setCellSource(eDoc, ec, { attributes, style: cell.style, dataStyle, document: tDoc, cell: tc })
	}

	private setCellSource(eDoc: XmlDocument, ec: number, source: CellSource): void {
		const cells = this.cellSources.get(eDoc) ?? new Map<number, CellSource>()

		cells.set(ec, source)
		this.cellSources.set(eDoc, cells)
		// It keeps the direction its text has there.
		this.keepMode(eDoc, ec, source.style)
	}

	// The tables in a cell written anew.
	private carryTables(tDoc: XmlDocument, tc: number, eDoc: XmlDocument, ec: number, tree: UnitTree, cell: number): void {
		const was = blocksIn(tDoc, tc).filter(block => tDoc.localName(block) === "tbl")

		if (was.length === 0 || cell < 0) return

		const now = blocksIn(eDoc, ec).filter(block => eDoc.localName(block) === "tbl")
		const tables = elementsOf(tree.document, cell).filter(child => elementName(tree.document, tree.namespaces, child) === "table:table")

		if (tables.length !== was.length) return

		pairTables(tDoc, was, eDoc, now).forEach((at, k) => {
			if (at >= 0) this.carryTable(tDoc, was[k] ?? -1, eDoc, now[at] ?? -1, tree, tables[k] ?? -1)
		})
	}

	// A table written anew in place of a source table: it keeps its name and the page style it starts, and its cells that
	// keep their text what they hold besides, each formula following the columns it names.
	private carryTable(tDoc: XmlDocument, t: number, eDoc: XmlDocument, e: number, tree: UnitTree, node: number): void {
		const name = tableName(tree, node)

		if (name !== undefined) {
			const names = this.tableNames.get(eDoc) ?? new Map<number, string>()

			names.set(e, name)
			this.tableNames.set(eDoc, names)
		}

		const styleName = attributeNamed(tree, node, "table:style-name")

		if (eDoc === this.doc.eBody && styleName !== undefined && !this.doc.masters.has(e) && this.startsPageStyle(e))
			this.keepStart("table", styleName, e)

		this.carryRows(tDoc, t, eDoc, e, tree, node, true)
	}

	// The cells of a table's rows written anew that are a source table's; `values`: with what they hold besides.
	private carryRows(tDoc: XmlDocument, t: number, eDoc: XmlDocument, e: number, tree: UnitTree, node: number, values: boolean): void {
		const tRows = rowsOf(tDoc, t)
		const eRows = rowsOf(eDoc, e)
		const sourceRows: number[] = []

		for (const { node: row, repeat } of sourceRowsOf(tree, node))
			for (let copy = 0; copy < repeat && sourceRows.length <= tRows.length; copy++) sourceRows.push(row)

		if (sourceRows.length !== tRows.length) return

		const was = remembered(index => shownOf(mergedTexts(tDoc, tRows[index] ?? -1)))
		const now = remembered(index => shownOf(mergedTexts(eDoc, eRows[index] ?? -1)))
		const rows =
			tRows.length === eRows.length && tRows.length * eRows.length > LIKE_LIMIT
				? pairedInOrder(
						matchBlocks(
							tRows.map(row => rowText(tDoc, row)),
							eRows.map(row => rowText(eDoc, row))
						),
						eRows.length
					)
				: pairLike(tRows.length, eRows.length, (removed, added) => cellsAlike(was(removed), now(added)))
		const partners = new Int32Array(eRows.length).fill(-1)

		rows.forEach((index, source) => {
			if (index >= 0) partners[index] = source
		})

		// Columns came or went: by the cells that show anything, whatever their places.
		const shifted = cellsOf(tDoc, tRows[0] ?? -1).length !== cellsOf(eDoc, eRows[0] ?? -1).length
		const keys = (document: XmlDocument, all: readonly number[]): RowKeys =>
			rowKeys(
				all.length,
				remembered(index => mergedTexts(document, all[index] ?? -1).filter(cell => !shifted || showsText(cell.text)))
			)
		const found = movedRows(partners, keys(tDoc, tRows), keys(eDoc, eRows))
		const went = rowPlaces(found)
		const columns = tableColumns(tDoc, t, eDoc, e, tRows, eRows, went.to)
		const name = tableName(tree, node)
		const pair = new TablePair(
			tree,
			sourceRows,
			{ document: tDoc, rows: tRows },
			{ document: eDoc, rows: eRows },
			found.to,
			columns?.cells
		)

		this.setTablePair(eDoc, e, pair)

		const formula = (source: string): string | undefined =>
			went.row === undefined && columns === undefined ? source : shiftedFormula(source, name, columns?.moved, went.row, went.span)

		tRows.forEach((_row, index) => this.carryCells(tDoc, eDoc, pair, index, values ? formula : undefined))
	}

	// A row whose cells pair with the source row's: changed cells' blocks rewritten in place. `retyped` takes the source
	// cells holding a value whose text the edit changed, `contents` what goes in cells without a content element.
	private replaceRow(
		tDoc: XmlDocument,
		tr: number,
		eDoc: XmlDocument,
		er: number,
		tree: UnitTree,
		sourceRow: number,
		retyped: Set<number>,
		contents: Map<number, string>,
		broken: { readonly from: number; readonly first: number } | undefined
	): Replacement[] | undefined {
		if (rowProperties(tDoc, tr) !== rowProperties(eDoc, er)) return undefined

		const tCells = cellsOf(tDoc, tr)
		const eCells = cellsOf(eDoc, er)
		const cells = sourceCells(tree, sourceRow)

		if (tCells.length !== eCells.length) return undefined

		// Each cell asked before any is written (as inPlace does the blocks).
		const pairs: {
			readonly tc: number
			readonly ec: number
			readonly cell: SourceCell
			readonly second: boolean
			// Undefined: it stays as it is.
			readonly emitters: readonly number[] | undefined
		}[] = []
		const tcPr = (document: XmlDocument, cell: number): string => {
			const node = childNamed(document, cell, "tcPr")

			return node < 0 ? "" : decodeUtf8(document.raw(node))
		}

		for (let k = 0; k < tCells.length; k++) {
			const tc = tCells[k] ?? -1
			const ec = eCells[k] ?? -1

			if (tcPr(tDoc, tc) !== tcPr(eDoc, ec)) return undefined

			const merged = tcPr(tDoc, tc).includes("vMerge") && !tcPr(tDoc, tc).includes('"restart"')

			if (merged) continue

			const cell = cells[pairs.length]

			if (cell === undefined || cell.covered) return undefined
			// The paragraph the table's page break or page-anchored frames show in, no longer the table's first.
			const second = broken !== undefined && firstParagraph(tDoc, tc) === broken.from && firstParagraph(eDoc, ec) !== broken.first
			const stays =
				!this.mode.prove && !second && equalBytes(tDoc.raw(tc), eDoc.raw(ec)) && !(eDoc === this.doc.eBody && this.touchesDirty(ec))
			const emitters = stays ? undefined : cellEmitters(tree, cell.node)

			if (!stays && emitters === undefined) return undefined

			pairs.push({ tc, ec, cell, second, emitters })
		}

		const out: Replacement[] = []

		for (const { tc, ec, cell, second, emitters } of pairs) {
			if (emitters === undefined) {
				if (eDoc === this.doc.eBody) appendAll(out, this.keptCellLists(ec, tDoc, tc, tree, cell.node))

				appendAll(out, this.nestedTables(tree, cell.node, tc))

				continue
			}

			this.keepMode(eDoc, ec, cell.style)

			const tBlocks = blocksIn(tDoc, tc)
			const eBlocks = blocksIn(eDoc, ec)

			if (!this.mode.prove && holdsValue(tree, cell.node) && cellText(tDoc, tc) !== cellText(eDoc, ec)) retyped.add(cell.node)

			const replaced =
				emitters.length === tBlocks.length && !second
					? this.replaceCell(tDoc, tBlocks, eDoc, eBlocks, tree, emitters, broken?.from)
					: undefined

			if (replaced !== undefined) {
				appendAll(out, replaced)

				continue
			}

			// The cell's content written anew inside its element.
			this.carryTables(tDoc, tc, eDoc, ec, tree, cell.node)
			this.carryLists(tDoc, tc, eDoc, ec, tree, cell.node)
			this.listsGone(tree, cell.node)
			this.writingAt = tree.document.start(cell.node) + tree.shift
			this.written += eBlocks.length

			let text: string

			try {
				text = this.emitter.blocks(eDoc, eBlocks)
			} catch (error) {
				this.lockCells(error, tDoc, tc)

				continue
			}

			if (tree.document.isSelfClosing(cell.node)) contents.set(cell.node, text)
			else {
				const start = tree.document.contentStart(cell.node) + tree.shift
				const end = tree.document.contentEnd(cell.node) + tree.shift

				out.push({ start, end, text })
			}
		}

		return out
	}

	// A cell's blocks paired with their source elements (`emitters`): each changed one rewritten in its own, those
	// removed taken out, new ones written beside the one before them (as inPlace does the body's); undefined where they
	// do not pair so, and the cell is written whole.
	private replaceCell(
		tDoc: XmlDocument,
		tBlocks: readonly number[],
		eDoc: XmlDocument,
		eBlocks: readonly number[],
		tree: UnitTree,
		emitters: readonly number[],
		broken: number | undefined
	): Replacement[] | undefined {
		if (this.mode.plainLists && emitters.some(node => inList(tree, node))) return undefined

		const { pairs, inserted } = this.pairBlocks(tBlocks, eBlocks, tDoc, eDoc)
		const paired = pairs.every((at, k) => {
			const t = tBlocks[k] ?? -1
			const e = eBlocks[at] ?? -1

			return (
				at < 0 ||
				(tDoc.localName(t) === eDoc.localName(e) &&
					(tDoc.localName(t) !== "p" || (!hasDeletedMark(eDoc, e) && numberingOf(tDoc, t) === numberingOf(eDoc, e))))
			)
		})
		// New items of a list go into it, beside an item that holds one paragraph and not before one whose start value they
		// would take; other blocks go outside lists.
		const placed = [...inserted].every(([after, blocks]) => {
			const node = emitters[Math.max(0, after)] ?? -1
			const numbering = numberingOf(tDoc, tBlocks[Math.max(0, after)] ?? -1)
			const next = numberingOf(tDoc, tBlocks[after + 1] ?? -1)

			if (
				next !== "" &&
				blocks.some(at => numberingOf(eDoc, eBlocks[at] ?? -1) === next) &&
				beginsStartValue(tree, emitters[after + 1] ?? -1)
			)
				return false

			return blocks.every(at => {
				const e = eBlocks[at] ?? -1

				return (
					!hasDeletedMark(eDoc, e) &&
					(!inList(tree, node) || (splitAlone(tree, node) && eDoc.localName(e) === "p" && numberingOf(eDoc, e) === numbering))
				)
			})
		})

		const first = firstParagraph(tDoc, tBlocks[0] ?? -1)

		if (
			!paired ||
			!placed ||
			numberPasses(
				emitters.map(node => ({ tree, node })),
				pairs
			) ||
			(first >= 0 && (first === broken || capBefore(tDoc, first) === broken) && (pairs[0] ?? -1) > 0)
		)
			return undefined

		// Text whose spans cannot be followed: written whole where paragraphs came or went.
		const whole = (error: unknown): boolean =>
			error instanceof OdtWriteRefusal && error.reason === "locked" && tBlocks.length !== eBlocks.length

		if (tBlocks.length !== eBlocks.length) {
			try {
				tBlocks.forEach((t, k) => {
					const e = eBlocks[pairs[k] ?? -1] ?? -1
					const changed = inserted.has(k) || (k === 0 && inserted.has(-1)) || (e >= 0 && !sameBlock(tDoc, t, eDoc, e))

					if (changed && tDoc.localName(t) === "p") this.followed(tree.document, tree.namespaces, emitters[k] ?? -1, tDoc, t)
				})
			} catch (error) {
				if (!whole(error)) throw error

				return undefined
			}
		}

		// Its lists continue what they continue in the edit.
		const lists = this.mode.prove || eDoc !== this.doc.eBody ? [] : this.listTags(tBlocks, eBlocks, tree, emitters, pairs, inserted)

		if (lists === undefined) return undefined

		try {
			const out: Replacement[] = [...lists]
			const gone: { readonly tree: UnitTree; readonly node: number }[] = []

			for (let k = -1; k < tBlocks.length; k++) {
				const node = emitters[Math.max(0, k)] ?? -1
				const t = tBlocks[Math.max(0, k)] ?? -1
				const e = k < 0 ? -1 : (eBlocks[pairs[k] ?? -1] ?? -1)

				if (k >= 0 && e < 0) {
					this.listsGone(tree, node)
					gone.push({ tree, node })
					this.written++
				} else if (
					k >= 0 &&
					(this.mode.prove || !sameBlock(tDoc, t, eDoc, e) || (eDoc === this.doc.eBody && this.touchesDirty(e)))
				) {
					const next = emitters[k + 1]
					const joins =
						next !== undefined && (pairs[k + 1] ?? -1) < 0 ? { tree, node: next, block: tBlocks[k + 1] ?? -1 } : undefined

					try {
						const replaced = this.replaceBlock(tDoc, t, eDoc, e, tree, node, joins)

						if (replaced === undefined) return undefined

						appendAll(out, replaced)
					} catch (error) {
						this.lockCells(error, tDoc, t)
					}
				} else if (k >= 0 && tDoc.localName(t) === "tbl") {
					const fixed = this.fixedTable(tree, node, t)

					if (fixed !== undefined) out.push(fixed)

					appendAll(out, this.nestedTables(tree, node, t))
				}

				const blocks = inserted.get(k)

				if (blocks === undefined) continue

				// A split's new half takes its characters' span styles from the paragraph it came from, and an id of its own.
				const source = tDoc.localName(t) === "p" ? this.followed(tree.document, tree.namespaces, node, tDoc, t) : undefined
				const item = inList(tree, node) ? tree.document.parent(node) : -1
				const beside = item < 0 ? node : item
				const at = (k < 0 ? tree.document.start(beside) : tree.document.end(beside)) + tree.shift
				const own = blocks.map(block => eBlocks[block] ?? -1)
				const texts = (): SourceText | undefined => (source === undefined ? undefined : { ...source, fresh: true })
				const name = item < 0 ? "" : tree.document.name(item)

				this.emitter.freshIds = k >= 0 && attributeOf(tree.document, tree.namespaces, node, "xml:id") !== undefined
				out.push({
					start: at,
					end: at,
					text:
						item < 0
							? this.emitter.blocks(eDoc, own, texts)
							: own
									.map(
										block => `<${name}>${this.emitter.paragraph(eDoc, block, undefined, undefined, texts())}</${name}>`
									)
									.join("")
				})
				this.emitter.freshIds = false
				this.written += blocks.length
			}

			appendAll(out, this.removals(gone, out))

			return out
		} catch (error) {
			if (!whole(error)) throw error

			return undefined
		}
	}

	// Gate 1 of one unit: its blocks rewritten from their translation, in place.
	private async proveUnit(unit: Unit, job: RtfJob | undefined): Promise<void> {
		const tree = this.plan.tree(unit)
		const lossy = this.plan.lossy(unit)

		if (lossy !== undefined) throw new OdtWriteRefusal("lossy", lossy)
		if (tree.structuralOpaque !== undefined) throw new OdtWriteRefusal("opaque", tree.structuralOpaque)
		if (tree.emitters === undefined) throw new OdtWriteRefusal("structure", "blocks the writer cannot pair with their elements")

		this.atomsOf([unit])

		const doc = this.doc
		// Gate 1 runs on the untouched translation: blocks are the translation's.
		const from = unit.origin.first

		if (this.anchorsBefore(unit).length > 0)
			this.placeAnchors([unit], doc.tBlocks.slice(from, from + unit.origin.count), doc.eBlocks.slice(from, from + unit.origin.count))

		const replacements: Replacement[] = []

		// A block at a time, the thread given back between (a unit can be a whole section).
		for (let k = 0; k < unit.origin.count; k++) {
			if (job?.due() === true) await turn(job)

			const block = doc.tBlocks[unit.origin.first + k] ?? -1
			const node = tree.emitters[k] ?? -1
			const opaque = tree.blockOpaque?.[k]

			if (opaque !== undefined) {
				this.failedBlocks.set(unit.origin.first + k, opaque)

				const fixed = this.fixedTable(tree, node, block)

				if (fixed !== undefined) replacements.push(fixed)

				appendAll(replacements, this.framesWithin(tree, node, block))

				continue
			}

			// The blocks after it its element made too (paragraphs a deletion in it took the marks before): one with it.
			const following: number[] = []

			while (tree.emitters[k + following.length + 1] === node) following.push(doc.eBlocks[from + k + following.length + 1] ?? -1)

			// Brought back apart (splitInPlace), they would each need a list item of their own beside paragraphs of
			// the same item: a unit that is rewritten only in place cannot write that.
			if (following.length > 0 && tree.structural && !splitAlone(tree, node))
				throw new OdtWriteRefusal("structure", "a paragraph split by a deletion beside others in its list item")

			let replaced: Replacement[] | undefined

			if (doc.tBody.localName(block) === "tbl" && elementName(tree.document, tree.namespaces, node) === "table:table") {
				// The thread given back between a table's rows too.
				const rows = this.tableRows(doc.tBody, block, doc.eBody, doc.eBlocks[from + k] ?? -1, tree, node)
				let step = rows.next()

				while (step.done !== true) {
					if (job?.due() === true) await turn(job)

					step = rows.next()
				}

				replaced = step.value
			} else replaced = this.replaceBlock(doc.tBody, block, doc.eBody, doc.eBlocks[from + k] ?? -1, tree, node, undefined, following)

			if (replaced === undefined) throw new OdtWriteRefusal("structure", "blocks the writer cannot rewrite in place")

			appendAll(replacements, replaced)
			k += following.length
		}

		this.segment(
			{ start: unit.origin.start, end: unit.origin.end, kind: "written", units: [unit], from, to: from + unit.origin.count },
			replacements
		)
	}
}

// The text:changed-region records of a header or footer (Part 3 §5.5.1: a text:tracked-changes of its own, its first
// element), by the change they are of.
function regionRecords(styles: XmlDocument, namespaces: Namespaces, region: number): Map<string, number> {
	const own = styles.firstChildElement(region)
	const records = new Map<string, number>()

	if (own < 0 || elementName(styles, namespaces, own) !== "text:tracked-changes") return records

	for (const record of elementsOf(styles, own)) {
		const id = attributeOf(styles, namespaces, record, "text:id") ?? attributeOf(styles, namespaces, record, "xml:id")

		if (id !== undefined) records.set(id, record)
	}

	return records
}

// How many elements the deletions marked more than once are read for again, in all.
const REPEATED_ELEMENTS = 20_000

// A walk through a text that goes into each deletion where it is marked. One marked again is read again, and so are those
// marked in it: deletions that each mark another twice double with every level. Past REPEATED_ELEMENTS nothing marked
// again is read, and what was read of the text says nothing.
class DeletionRepeats {
	private readonly seen = new Set<string>()
	private readonly open = new Set<string>()
	private repeating = 0
	private left = REPEATED_ELEMENTS
	// Whether the allowance ran out on this text.
	spent = false

	get isRepeat(): boolean {
		return this.repeating > 0
	}

	// Counts one element read; false past the allowance.
	step(): boolean {
		if (this.repeating === 0) return true
		if (this.left > 0) {
			this.left--

			return true
		}

		this.spent = true

		return false
	}

	// Reads a deletion's text where it is marked. (A mark in its own deletion's text shows nothing.)
	within(id: string, read: () => void): void {
		if (this.open.has(id)) return

		const again = this.seen.has(id)

		this.seen.add(id)
		this.open.add(id)
		if (again) this.repeating++
		if (this.step()) read()
		if (again) this.repeating--
		this.open.delete(id)
	}
}

// The paragraphs each tracked deletion of a header or footer holds, by its id.
function deletionsOf(styles: XmlDocument, namespaces: Namespaces, region: number): Map<string, readonly number[]> {
	const deletions = new Map<string, readonly number[]>()
	const named = (node: number): string => elementName(styles, namespaces, node)

	for (const [id, record] of regionRecords(styles, namespaces, region)) {
		const deletion = elementsOf(styles, record).find(change => named(change) === "text:deletion")

		if (deletion !== undefined) deletions.set(id, deletedParagraphs(styles, named, deletion).paragraphs)
	}

	return deletions
}

// The text:tracked-changes a header or footer `region` written as `text` starts with ("" for none; Part 3 §5.5.1 allows
// one in each): the changes the write recorded and those of its own that something copied (a frame, in the text or in a
// change just recorded) still names.
function storyRecords(
	styles: XmlDocument,
	namespaces: Namespaces,
	region: number,
	declarations: string,
	changes: readonly string[],
	text: string
): string {
	const own = styles.firstChildElement(region)
	const kept = keptRecords(styles, regionRecords(styles, namespaces, region), [text, ...changes])
	const records = [...kept, ...changes].join("")

	if (records === "") return ""
	if (own < 0 || elementName(styles, namespaces, own) !== "text:tracked-changes")
		return `<text:tracked-changes${declarations}>${records}</text:tracked-changes>`

	const open = decodeUtf8(styles.raw(own).subarray(0, styles.openEnd(own) - styles.start(own)))

	return `${open.replace(/\s*\/?>$/u, ">")}${records}</${styles.name(own)}>`
}

// The markup of those of `records` that `markup` names, and those a deletion among them names in turn.
function keptRecords(styles: XmlDocument, records: ReadonlyMap<string, number>, markup: readonly string[]): string[] {
	if (records.size === 0) return []

	const byName = new Map([...records].map(([id, record]) => [esc(id), record]))
	const kept = new Map<string, string>()
	const pending = [...markup]

	for (let text = pending.pop(); text !== undefined; text = pending.pop())
		for (const [, name = ""] of text.matchAll(/change-id="([^"]*)"/gu)) {
			const record = byName.get(name)

			if (record === undefined || kept.has(name)) continue

			const raw = decodeUtf8(styles.raw(record))

			kept.set(name, raw)
			pending.push(raw)
		}

	return [...byName.keys()].flatMap(name => kept.get(name) ?? [])
}

// A section's headers and footers, and whether its first page has others.
const HEADER_SETUP = /<w:(?:(?:header|footer)Reference|titlePg)(?: [^>]*)?\/>/gu

const PAGE_BREAK = /<w:pageBreakBefore(?: [^>]*)?\/>/u

// Neither page break of a paragraph style (startTagOf).
const NO_BREAKS: ReadonlyMap<string, undefined> = new Map([
	["fo:break-before", undefined],
	["fo:break-after", undefined]
])

// A paragraph property that ODF has in parts, each a property of its own: the parts, each with its ODF attributes and what
// says there is none (undefined: nothing does).
const STYLE_PARTS: readonly (readonly [
	local: string,
	parts: readonly (readonly [part: string, attributes: readonly (readonly [name: string, none: string | undefined])[]])[]
])[] = [
	[
		"ind",
		[
			["left", [["fo:margin-left", "0pt"]]],
			["right", [["fo:margin-right", "0pt"]]],
			["firstLine", [["fo:text-indent", "0pt"]]]
		]
	],
	[
		"pBdr",
		SIDES.map(
			side =>
				[
					side,
					[
						[`fo:border-${side}`, "none"],
						[`fo:padding-${side}`, "0pt"],
						[`style:border-line-width-${side}`, undefined]
					]
				] as const
		)
	],
	[
		"widowControl",
		[
			[
				"val",
				[
					["fo:widows", "0"],
					["fo:orphans", "0"]
				]
			]
		]
	]
]

// One of those parts of a property a style shows, as text to compare.
function partOf(props: Props, local: string, part: string): string {
	const value = props.get(local)

	if (local === "pBdr") return new RegExp(`<${part}(?: [^>]*)?>`, "u").exec(value?.children ?? "")?.[0] ?? ""

	return value?.attributes.get(part) ?? (local === "ind" ? "0" : String(value !== undefined))
}

// Whether a style of the source sets a right-to-left writing mode (style:writing-mode "rl-tb", "rl").
function setsRightToLeft(plan: OdtPlan): boolean {
	const mode = encodeUtf8('writing-mode="rl')

	return indexOf(plan.contentBytes.subarray(0, plan.prologueEnd), mode, 0) >= 0 || indexOf(plan.stylesBytes, mode, 0) >= 0
}

// The w:sectPr of the section a paragraph ends; -1 for none.
function sectionEnd(document: XmlDocument, block: number): number {
	const pPr = document.localName(block) === "p" ? childNamed(document, block, "pPr") : -1

	return pPr < 0 ? -1 : childNamed(document, pPr, "sectPr")
}

// Whether a unit is the paragraph the translation adds to end a section in after a table: no element's.
function isCarrier(unit: Unit): boolean {
	return unit.origin.count > 0 && unit.origin.start === unit.origin.end
}

// What each block is and shows, for finding it again in the edit.
function blockTexts(document: XmlDocument, blocks: readonly number[]): string[] {
	return blocks.map(block => `${document.localName(block)}:${document.textContent(block).slice(0, 200)}`)
}

// The style a paragraph names (w:pStyle); "" for none.
function styleOf(document: XmlDocument, paragraph: number): string {
	const pPr = childNamed(document, paragraph, "pPr")

	return (pPr < 0 ? undefined : document.attribute(childNamed(document, pPr, "pStyle"), "w:val")) ?? ""
}

// The page number a section restarts its pages at (w:pgNumType w:start).
function pageStart(document: XmlDocument, sectPr: number): string | undefined {
	const numbering = childNamed(document, sectPr, "pgNumType")

	return numbering < 0 ? undefined : document.attribute(numbering, "w:start")
}

// Where a header or footer goes in a master page: after those that come before it (Part 3 §16.9).
function regionPlace(styles: XmlDocument, namespaces: Namespaces, master: number, element: string): number {
	const rank = REGIONS.indexOf(element)
	let at = styles.isSelfClosing(master) ? styles.end(master) : styles.contentStart(master)

	for (const child of elementsOf(styles, master)) {
		const own = REGIONS.indexOf(masterRegionKind(elementName(styles, namespaces, child)) ?? "")

		if (own >= 0 && own < rank) at = styles.end(child)
	}

	return at
}

// A source element's start tag `open` with attributes set, or taken out (undefined), by canonical name.
function startTagOf(
	tree: Pick<UnitTree, "document" | "namespaces">,
	node: number,
	open: string,
	changes: ReadonlyMap<string, string | undefined>
): string {
	const attributes = tree.document.attributes(node)
	let out = open
	let added = ""

	for (const [canonical, value] of changes) {
		const attribute = attributes.find(item => canonicalAttribute(tree.namespaces, node, item.name) === canonical)
		const colon = canonical.indexOf(":")
		const space = canonical.slice(0, colon) as keyof typeof OdfNs
		const name = attribute?.name ?? `${tree.namespaces.prefixFor(node, OdfNs[space]) ?? space}:${canonical.slice(colon + 1)}`

		if (attribute !== undefined) out = out.replace(new RegExp(`\\s${name.replaceAll(".", "\\.")}\\s*=\\s*(?:"[^"]*"|'[^']*')`, "u"), "")
		if (value !== undefined) added += ` ${name}="${esc(value)}"`
	}

	const close = out.endsWith("/>") ? out.length - 2 : out.length - 1

	return `${out.slice(0, close)}${added}${out.slice(close)}`
}

// A source element's start tag (`open`) and the same with its `canonical` attribute set to `value` (`tag`), added after
// the element's name where it has none. The value is written literally (a function replacer: no "$" patterns).
function startTagWith(tree: UnitTree, node: number, canonical: string, value: string): { readonly open: string; readonly tag: string } {
	const document = tree.document
	const open = decodeUtf8(document.raw(node).subarray(0, document.openEnd(node) - document.start(node)))
	const attribute = [...document.attributes(node)].find(item => canonicalAttribute(tree.namespaces, node, item.name) === canonical)
	const written = `"${esc(value)}"`
	const tag =
		attribute === undefined
			? open.replace(/^(<[^\s/>]+)/u, (head: string) => `${head} ${canonical}=${written}`)
			: open.replace(
					new RegExp(`(\\s${attribute.name.replace(/[.]/gu, "\\.")}\\s*=\\s*)(["'])[^"']*\\2`, "u"),
					(_match: string, lead: string) => `${lead}${written}`
				)

	return { open, tag }
}

// Whether two sections of a document have the same page size and margins.
function sameSetup(document: XmlDocument, a: number, b: number): boolean {
	const property = (sectPr: number, local: string): string => {
		const child = childNamed(document, sectPr, local)

		return child < 0 ? "" : canonicalElement(document, child)
	}

	return property(a, "pgSz") === property(b, "pgSz") && property(a, "pgMar") === property(b, "pgMar")
}

// Columns (style:columns, Part 3 §17.12) of `count` with a gap of `gapTwips`, "" for one; columns of unequal widths
// (w:equalWidth "0") are refused.
function columnsMarkup(count: number, gapTwips: number, separator: boolean, equalWidth: string | undefined): string {
	if (equalWidth === "0") throw new OdtWriteRefusal("sections", "columns of unequal widths")

	return count > 1
		? `<style:columns fo:column-count="${count}" fo:column-gap="${twipsPoints(gapTwips)}">${separator ? COLUMN_SEPARATOR : ""}</style:columns>`
		: ""
}

type SectionLayout = OdtTranslation["sections"][number]

// A header or footer of the source, translated; `forms`: its blocks' (blockForms).
interface HeaderOrigin {
	readonly origin: OdtOrigin
	readonly region: number
	readonly tDoc: XmlDocument
	readonly tBlocks: readonly number[]
	forms: readonly string[] | undefined
}

// One a rewritten header or footer takes its atoms and paragraphs from.
interface StoryRegion {
	readonly tree: UnitTree
	readonly tDoc: XmlDocument
	readonly tBlocks: readonly number[]
}

// A header or footer as written: the space beside it (twips), which is not in its text, and its tracked changes.
interface PartText {
	readonly gap: number
	readonly records: string
	readonly text: string
}

// Whether the pages of a page layout show a header (footer), the space beside it, and whether they did so as they are to.
interface StatedRegion {
	readonly shown: boolean
	readonly gap: number
	readonly kept: boolean
}

// How a section's page style is written (OdtWrite.sectionPages).
interface SectionPages {
	// What it shows and is set up as, on the page styles it was: alike for sections one page style serves.
	readonly key: string
	readonly changed: boolean
	// Whether that is its first page alone, the page style of the others staying as it was.
	readonly pagesKept: boolean
	readonly regions: PageRegions
	// Those of the first page, where that has a page style of its own.
	readonly first: PageRegions | undefined
	readonly names: readonly string[]
	// Those of them written anew in place for it and like ones.
	readonly inPlace: ReadonlySet<string>
}

// A page style the write makes, or writes anew (`copy` false), from master page `source` (-1: none).
interface PageStyle {
	readonly source: number
	readonly name: string
	readonly copy: boolean
	readonly regions: PageRegions
	readonly gaps: ReadonlyMap<RegionKind, number>
	readonly layout: string | undefined
	// The page style its first page leads to: undefined as `source` has it, "" for none.
	readonly next: string | undefined
	readonly textWidth: number
}

// The space (twips) a page layout puts beside its header or footer.
function regionSpacing(layout: OdfPageLayout | undefined, kind: RegionKind): number {
	const value = kind === "header" ? layout?.header?.attributes.get("fo:margin-bottom") : layout?.footer?.attributes.get("fo:margin-top")

	return Math.max(0, twipsOf(parseLength(value) ?? 0))
}

// How wide (twips) a page layout's text is; -1 where it does not say.
function layoutTextWidth(layout: OdfPageLayout | undefined): number {
	const [width, left, right] = ["fo:page-width", "fo:margin-left", "fo:margin-right"].map(name =>
		parseLength(layout?.properties.attributes.get(name))
	)

	return width === undefined || left === undefined || right === undefined ? -1 : twipsOf(width) - twipsOf(left) - twipsOf(right)
}

function textWidthOf(document: XmlDocument, sectPr: number): number {
	const value = (local: string, key: string): number => Number(document.attribute(childNamed(document, sectPr, local), `w:${key}`) ?? "0")

	return value("pgSz", "w") - value("pgMar", "left") - value("pgMar", "right")
}

// A source cell as its translation's cells show it: its element (`node`: -1 where it repeats, for one to rewrite in
// place).
interface SourceCell {
	readonly node: number
	readonly element: number
	readonly style: string | undefined
	readonly covered: boolean
}

function sourceCells(tree: UnitTree, row: number): SourceCell[] {
	const out: SourceCell[] = []
	const document = tree.document
	let positions = 0

	for (let cell = document.firstChildElement(row); cell >= 0; cell = document.nextSiblingElement(cell)) {
		const name = elementName(document, tree.namespaces, cell)

		if (name !== "table:table-cell" && name !== "table:covered-table-cell") continue

		const repeat = Math.max(1, Number(attributeNamed(tree, cell, "table:number-columns-repeated") ?? "1") || 1)
		// The translator writes at most MAX_COLUMNS positions per row: a crafted repeat count expands no further.
		const kept = Math.min(repeat, MAX_COLUMNS - positions)

		positions += kept

		if (name === "table:table-cell") {
			const style = attributeNamed(tree, cell, "table:style-name")

			for (let k = 0; k < kept; k++) out.push({ node: repeat > 1 ? -1 : cell, element: cell, style, covered: repeat > 1 })
		}

		if (positions >= MAX_COLUMNS) break
	}

	return out
}

// The last paragraph or table of a unit's flow (its translation may end with a section's carrier).
function lastBlock(tree: UnitTree): number | undefined {
	for (let at = tree.node; at >= 0;) {
		const name = elementName(tree.document, tree.namespaces, at)

		if (name === "text:p" || name === "text:h" || name === "table:table") return at
		if (name !== "text:section" && name !== "text:list" && name !== "text:list-item") return undefined

		at = elementsOf(tree.document, at).at(-1) ?? -1
	}

	return undefined
}

// The paragraphs a source table's cells hold, those of the lists and tables in them too, in order.
function* paragraphsUnder(tree: UnitTree, node: number): Generator<number, void> {
	const { document, namespaces } = tree

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (/^text:[ph]$/u.test(elementName(document, namespaces, child))) yield child
		else yield* paragraphsUnder(tree, child)
}

// The rows of a source table, in order.
function sourceRowsOf(tree: UnitTree, table: number): SourceRow[] {
	const out: SourceRow[] = []
	const collect = (container: number, header: number): void => {
		for (const child of elementsOf(tree.document, container)) {
			const name = elementName(tree.document, tree.namespaces, child)

			if (name === "table:table-row") {
				const repeated = attributeNamed(tree, child, "table:number-rows-repeated")

				out.push({ node: child, repeat: Math.max(1, Number(repeated ?? "1") || 1), header })
			} else if (name === "table:table-header-rows") collect(child, child)
			else if (name === "table:table-rows" || name === "table:table-row-group") collect(child, header)
		}
	}

	collect(table, -1)

	return out
}

// The cells of a translated row with their source cells, those a vertical merge continues left out.
function sourceCellsOf(tDoc: XmlDocument, tr: number, tree: UnitTree, row: number): { readonly tc: number; readonly cell: SourceCell }[] {
	const cells = row < 0 ? [] : sourceCells(tree, row)
	const out: { readonly tc: number; readonly cell: SourceCell }[] = []

	for (const tc of cellsOf(tDoc, tr)) {
		const tcPr = childNamed(tDoc, tc, "tcPr")
		const merge = tcPr < 0 ? -1 : childNamed(tDoc, tcPr, "vMerge")

		if (merge >= 0 && tDoc.attribute(merge, "w:val") !== "restart") continue

		const cell = cells[out.length]

		if (cell === undefined) break

		out.push({ tc, cell })
	}

	return out
}

// A cell's paragraphs (those of its lists too) and nested tables as the translator writes them: one block each, nothing
// else.
function cellEmitters(tree: UnitTree, cell: number): number[] | undefined {
	const out: number[] = []
	const flow = (container: number): boolean => {
		for (const child of elementsOf(tree.document, container)) {
			const name = elementName(tree.document, tree.namespaces, child)

			if (name === "text:p" || name === "text:h" || name === "table:table") out.push(child)
			else if (name === "text:list" || name === "text:list-item" || name === "text:list-header") {
				if (!flow(child)) return false
			} else if (name !== "text:soft-page-break") return false
		}

		return true
	}

	return cell >= 0 && flow(cell) ? out : undefined
}

// The outermost text:list of a table cell around a block's element (-1: none).
function cellList(tree: UnitTree, node: number): number {
	let list = -1

	for (let at = node; at >= 0; at = tree.document.parent(at)) {
		const name = elementName(tree.document, tree.namespaces, at)

		if (name === "table:table-cell") break
		if (name === "text:list") list = at
	}

	return list
}

// Comparisons past which tables pair in order (each reads two tables' cells).
const TABLES_LIMIT = 10_000

// The edited table (its place in `now`; -1: none) each source table of `was` became, in order: by how alike they are.
// `alike`: only those that share something.
function pairTables(tDoc: XmlDocument, was: readonly number[], eDoc: XmlDocument, now: readonly number[], alike = false): number[] {
	if (!alike && was.length === 1 && now.length === 1) return [0]

	const shown = (document: XmlDocument, table: number): ShownCells =>
		shownCells(
			rowsOf(document, table)
				.flatMap(row => cellsOf(document, row))
				.map(cell => document.textContent(cell))
		)
	const before = remembered(index => shown(tDoc, was[index] ?? -1))
	const after = remembered(index => shown(eDoc, now[index] ?? -1))

	return pairLike(
		was.length,
		now.length,
		(removed, added) => {
			const score = cellsAlike(before(removed), after(added))

			return alike && score === 0 ? undefined : score
		},
		TABLES_LIMIT
	)
}

// Tables by the text of each of their cells (once for each cell).
function tablesByText(document: XmlDocument, blocks: readonly number[]): Map<string, number[]> {
	const out = new Map<string, number[]>()

	for (const table of blocks) {
		if (document.localName(table) !== "tbl") continue

		for (const cell of rowsOf(document, table).flatMap(row => cellsOf(document, row))) {
			const text = cellText(document, cell)
			const known = out.get(text)

			if (!showsText(text)) continue
			if (known === undefined) out.set(text, [table])
			else known.push(table)
		}
	}

	return out
}

function rowText(document: XmlDocument, row: number): string {
	return cellsOf(document, row)
		.map(cell => cellText(document, cell))
		.join("\u0001")
}

// `make`, asked once for each index.
function remembered<T>(make: (index: number) => T): (index: number) => T {
	const known = new Map<number, T>()

	return index => {
		const made = known.get(index) ?? make(index)

		known.set(index, made)

		return made
	}
}

// What a table's or a row's cells show together, and each one's text with how often it comes (without empty ones).
interface ShownCells {
	readonly text: string
	readonly cells: ReadonlyMap<string, number>
	readonly count: number
}

function shownCells(texts: readonly string[]): ShownCells {
	const cells = new Map<string, number>()
	const shown = texts.filter(showsText)

	for (const text of shown) cells.set(text, (cells.get(text) ?? 0) + 1)

	return { text: shown.join(""), cells, count: shown.length }
}

interface MergedText {
	readonly text: string
	// Of a vertical merge, which shows its text in whatever row is its first now.
	readonly merged: boolean
}

function mergedTexts(document: XmlDocument, row: number): MergedText[] {
	return cellsOf(document, row).map(cell => ({ text: cellText(document, cell), merged: mergeOf(document, cell) !== undefined }))
}

function rowKey(document: XmlDocument, row: number): string {
	const raw = document.raw(row)

	return `${fnv(raw)}:${raw.length}`
}

// `rows`: all each row is (undefined: what it shows alone tells it).
function rowKeys(count: number, texts: (index: number) => readonly MergedText[], rows?: readonly string[]): RowKeys {
	const text = remembered(index => {
		const shown = texts(index).map(cell => cell.text)

		return shown.some(showsText) ? shown.join(CELL_END) : ""
	})

	return { count, row: rows === undefined ? text : index => rows[index] ?? "", text }
}

// A row's cells, merged ones only where it has no others.
function shownOf(cells: readonly MergedText[]): ShownCells {
	const unmerged = cells.filter(cell => !cell.merged && showsText(cell.text))

	return shownCells((unmerged.length > 0 ? unmerged : cells).map(cell => cell.text))
}

// How alike they are, whatever cells came or went: the share of them in both, or how alike the whole text is where that
// is more (one of few typed into).
function cellsAlike(a: ShownCells, b: ShownCells): number {
	if (a.count === 0 || b.count === 0) return a.count === b.count ? 1 : 0

	let shared = 0

	for (const [text, times] of a.cells) shared += Math.min(times, b.cells.get(text) ?? 0)

	return Math.max(shared / Math.max(a.count, b.count), likeness(a.text, b.text))
}

function isHeaderRow(document: XmlDocument, row: number): boolean {
	const trPr = childNamed(document, row, "trPr")
	const header = trPr < 0 ? -1 : childNamed(document, trPr, "tblHeader")

	return header >= 0 && !["0", "false", "off"].includes(document.attribute(header, "w:val") ?? "true")
}

// A row's properties but whether it is a header row, which its place says (table:table-header-rows).
function rowProperties(document: XmlDocument, row: number): string {
	const trPr = childNamed(document, row, "trPr")
	let out = ""

	for (const child of trPr < 0 ? [] : elementsOf(document, trPr))
		if (document.localName(child) !== "tblHeader") out += decodeUtf8(document.raw(child))

	return out
}

// Items of two lists paired by `match`, the changed ones between two matched pairs in order (-1: removed).
function pairedInOrder(match: Int32Array, count: number): number[] {
	const pairs = [...match]
	let previousA = -1
	let previousB = -1

	for (let a = 0; a <= pairs.length; a++) {
		const b = a < pairs.length ? (pairs[a] ?? -1) : count

		if (b < 0) continue

		for (let k = 1; previousA + k < a && previousB + k < b; k++) pairs[previousA + k] = previousB + k

		previousA = a
		previousB = b
	}

	return pairs
}

// Where each column of a table went (`rows`: where each row did): undefined where none is seen to have moved. A column is
// told by what its cells show, half of them at least as they were. `cells`: each column's place, those not told paired
// in order; `moved`: only those told.
interface TableColumns {
	readonly cells: readonly number[]
	readonly moved: (column: number) => number | undefined
}

function tableColumns(
	tDoc: XmlDocument,
	t: number,
	eDoc: XmlDocument,
	e: number,
	tRows: readonly number[],
	eRows: readonly number[],
	rows: readonly number[]
): TableColumns | undefined {
	const gridOf = (document: XmlDocument, table: number): number => {
		const grid = childNamed(document, table, "tblGrid")

		return grid < 0 ? 0 : elementsOf(document, grid).length
	}
	const before = gridOf(tDoc, t)
	const after = gridOf(eDoc, e)
	const was: (string | null)[][] = []
	const now: (string | null)[][] = []
	// A formula counts the cells of a row, not the columns of a grid some of them span.
	let whole = true

	tRows.forEach((tr, index) => {
		const er = eRows[rows[index] ?? -1]

		if (er === undefined) return

		const tTexts = columnTexts(tDoc, tr, before)
		const eTexts = columnTexts(eDoc, er, after)

		whole &&= tTexts.length === cellsOf(tDoc, tr).length && eTexts.length === cellsOf(eDoc, er).length
		was.push(tTexts)
		now.push(eTexts)
	})

	const alike = (a: number, b: number): number | undefined => {
		let shown = 0
		let same = 0

		was.forEach((texts, row) => {
			const text = texts[a] === undefined ? "" : texts[a]
			const beside = now[row]?.[b]
			const other = beside === undefined ? "" : beside

			// A cell over several columns says nothing of one of them.
			if (text === null || other === null) return

			if (text !== "" || other !== "") shown++
			if (text !== "" && text === other) same++
		})

		// The same place where another is as alike.
		return same * 2 >= shown ? (shown === 0 ? 1 : same / shown) - (a === b ? 0 : 0.0001) : undefined
	}

	if (before === after && Array.from({ length: before }, (_unused, k) => alike(k, k)).every(score => score !== undefined))
		return undefined

	const told = pairLike(before, after, alike)

	if (before === after && told.every((at, column) => at < 0 || at === column)) return undefined

	const cells = pairedInOrder(Int32Array.from(told), after)

	return { cells, moved: column => (whole ? told[column] : undefined) }
}

// What a row's cells show by their grid columns, null for one that spans several.
function columnTexts(document: XmlDocument, row: number, columns: number): (string | null)[] {
	const out: (string | null)[] = []

	for (const cell of cellsOf(document, row)) {
		const tcPr = childNamed(document, cell, "tcPr")
		const span = tcPr < 0 ? 1 : Number(document.attribute(childNamed(document, tcPr, "gridSpan"), "w:val") ?? "1") || 1

		const text = span > 1 ? null : cellText(document, cell)

		// Paragraphs that show nothing are "".
		out.push(text === null || showsText(text) ? text : "")

		for (let k = 1; k < span && out.length < columns; k++) out.push(null)
	}

	return out
}

// The first child element of `node` (-1: none) with the canonical name `name`, or -1.
function childElement(document: XmlDocument, namespaces: Namespaces, node: number, name: string): number {
	for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (elementName(document, namespaces, child) === name) return child
	}

	return -1
}

// The left indent paragraph properties give, in twips.
function leftOf(props: Props): number {
	return Number(props.get("ind")?.attributes.get("left") ?? "0") || 0
}

// `tabs` as the style:tab-stops of a style:paragraph-properties element (its first child, ODF 1.3 Part 3 §17.6), in place
// of the one it has. `open`: its start tag as written.
function tabsReplacement(
	document: XmlDocument,
	namespaces: Namespaces,
	properties: number,
	tabs: string | undefined,
	declarations: string,
	open: string
): Replacement {
	const text = tabStopsMarkup(tabs).replace(/^<style:tab-stops/u, `$&${declarations}`)
	const source = childElement(document, namespaces, properties, "style:tab-stops")

	if (source >= 0) return { start: document.start(source), end: document.end(source), text }
	if (!document.isSelfClosing(properties)) return { start: document.openEnd(properties), end: document.openEnd(properties), text }

	return {
		start: document.start(properties),
		end: document.end(properties),
		text: `${open.replace(/\s*\/>$/u, ">")}${text}</${document.name(properties)}>`
	}
}

// The paragraphs in a table (or in one of its rows, cells or blocks), in order, its nested tables' too.
function paragraphsIn(document: XmlDocument, node: number): number[] {
	if (document.localName(node) === "p") return [node]

	return elementsOf(document, node).flatMap(child =>
		document.localName(child) === "tcPr" || document.localName(child) === "trPr" ? [] : paragraphsIn(document, child)
	)
}

function rowsOf(document: XmlDocument, table: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(table); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === "tr") out.push(child)
	}

	return out
}

// The office:version a stream's root states; absent, 1.1 (ODF 1.0 and 1.1 make it optional, §2.1.2; 1.2 on requires it).
function odfVersion(rootOpen: string): number {
	const version = Number(/\s[A-Za-z0-9_.-]*:?version="([0-9.]+)"/u.exec(rootOpen)?.[1] ?? "1.1")

	return Number.isFinite(version) ? version : 1.1
}

// Where a source table fixedTable restyles stands: its translation, and the styles and stream of its text.
interface FixedStory {
	readonly tDoc: XmlDocument
	readonly scope: StyleScope
	readonly stream: Stream
}

// A source block's element in a unit being rewritten in place.
interface InPlaceEmitter {
	readonly tree: UnitTree
	readonly node: number
	readonly opaque: string | undefined
	readonly block: number
}

// A region's source blocks paired with its edited ones (pairBlocks): each source block's (-1: none), the edited ones that
// have none by the source block they follow (-1: before the first), and the tables of contents on both sides.
interface PairedBlocks {
	readonly pairs: readonly number[]
	readonly inserted: Map<number, number[]>
	readonly tSpans: readonly [number, number][]
	readonly eSpans: readonly [number, number][]
}

// What the source blocks of one paragraph element became (splitPieces): the edited paragraphs written as one each, none
// where the element stays, goes or is locked.
interface SplitPieces {
	readonly same: boolean
	readonly opaque: string | undefined
	readonly paragraphs: readonly (readonly number[])[]
}

// Whether a paragraph element is alone in its list item, or in none.
function splitAlone(tree: UnitTree, node: number): boolean {
	const document = tree.document
	const parent = document.parent(node)
	const name = parent > 0 ? elementName(document, tree.namespaces, parent) : ""

	return (
		(name !== "text:list-item" && name !== "text:list-header") ||
		(document.firstChildElement(parent) === node && document.nextSiblingElement(node) < 0)
	)
}

// Whether a list item loses its first paragraph and keeps a later one, which would take its number but for unnumberedItem, or
// goes with a start value the next one would have to take: by the source blocks' elements and the edited blocks they became
// (-1: removed).
function numberPasses(emitters: readonly { readonly tree: UnitTree; readonly node: number }[], pairs: readonly number[]): boolean {
	if (!pairs.includes(-1)) return false

	// By list item, its first paragraph, and whether that stays.
	const items = new Map<UnitTree, Map<number, { readonly node: number; stays: boolean }>>()
	// The elements something of stays in.
	const kept = new Map<UnitTree, Set<number>>()

	for (const [k, { tree, node }] of emitters.entries()) {
		if ((pairs[k] ?? -1) < 0) continue

		const held = kept.get(tree) ?? new Set<number>()

		kept.set(tree, held)

		for (let at = node; at > 0 && !held.has(at); at = tree.document.parent(at)) held.add(at)
	}

	for (const [k, { tree, node }] of emitters.entries()) {
		const parent = tree.document.parent(node)
		const stays = (pairs[k] ?? -1) >= 0

		if (parent <= 0 || elementName(tree.document, tree.namespaces, parent) !== "text:list-item") continue

		const known = items.get(tree) ?? new Map<number, { readonly node: number; stays: boolean }>()
		const first = known.get(parent)

		items.set(tree, known)

		if (first === undefined) known.set(parent, { node, stays })
		else if (first.node === node) first.stays ||= stays
		else if (stays && !first.stays && unnumberedItem(tree, parent, item => kept.get(tree)?.has(item) === true) === undefined)
			return true
	}

	// (In a list that can only be written in place, the last item's is none's.)
	for (const [tree, known] of items)
		for (const [item, first] of known)
			if (
				!first.stays &&
				attributeNamed(tree, item, "text:start-value") !== undefined &&
				(!tree.structural || tree.document.nextSiblingElement(item) >= 0)
			)
				return true

	return false
}

// How a list item that loses its first paragraph leaves its later ones without a number, where the list can only be written in
// place: as its list's header (text:list-header) where it is the first, else as later ones of the item before it, `kept` with
// something in it. Undefined where neither can stand for it.
function unnumberedItem(
	{ document, namespaces, structural }: UnitTree,
	item: number,
	kept: (item: number) => boolean
): { readonly before: number } | undefined {
	// Without a number, it starts at none.
	const attributes = [...document.attributes(item)].filter(({ name }) => name !== "text:start-value")

	if (!structural || elementName(document, namespaces, item) !== "text:list-item") return undefined

	let before = -1

	for (let at = document.firstChildElement(document.parent(item)); at >= 0 && at !== item; at = document.nextSiblingElement(at))
		before = at

	if (before < 0) return attributes.every(({ name }) => name === "xml:id") ? { before } : undefined

	return attributes.length === 0 && /^text:list-(?:item|header)$/u.test(elementName(document, namespaces, before)) && kept(before)
		? { before }
		: undefined
}

// Whether `node` begins a list item that has a start value.
function beginsStartValue(tree: UnitTree, node: number): boolean {
	const parent = node < 0 ? -1 : tree.document.parent(node)

	return (
		parent > 0 &&
		elementName(tree.document, tree.namespaces, parent) === "text:list-item" &&
		tree.document.firstChildElement(parent) === node &&
		attributeNamed(tree, parent, "text:start-value") !== undefined
	)
}

function sameEmitter(a: InPlaceEmitter | undefined, b: InPlaceEmitter): boolean {
	return a !== undefined && a.node === b.node && a.tree === b.tree
}

// Whether `replacements` take the place of a whole block of a unit, not of its start tag alone.
function writesWhole({ document, emitters, shift }: UnitTree, replacements: readonly Replacement[]): boolean {
	return (
		emitters?.some(node =>
			replacements.some(({ start, end }) => start <= document.start(node) + shift && end >= document.end(node) + shift)
		) === true
	)
}

// The outermost list an element is in, or -1.
function outerList({ document, namespaces }: UnitTree, node: number): number {
	let list = -1

	for (let at = document.parent(node); at > 0; at = document.parent(at))
		if (elementName(document, namespaces, at) === "text:list") list = at

	return list
}

// Whether an element is a direct child of a list item.
function listItem({ document, namespaces }: UnitTree, node: number): boolean {
	const parent = document.parent(node)

	return parent > 0 && /^text:list-(?:item|header)$/u.test(elementName(document, namespaces, parent))
}

function numberingOf(document: XmlDocument, paragraph: number): string {
	const pPr = childNamed(document, paragraph, "pPr")
	const numPr = pPr < 0 ? -1 : childNamed(document, pPr, "numPr")

	return numPr < 0 ? "" : canonicalElement(document, numPr)
}

// Which written paragraphs take after a source one (EmitContext.paragraphSources): those in a list, those out of one, or
// ("later") none, its indents being its place's in its list item.
function sourcePlace(source: ParagraphSource): string {
	return !source.listed ? "plain" : source.numPr !== undefined || !source.pPr.includes("<ind") ? "listed" : "later"
}

// A source paragraph as a written one may take after: its start tag, and its translation's properties (less what the
// tables beside it add, `shift`).
function paragraphSource(
	tree: UnitTree,
	node: number,
	tDoc: XmlDocument,
	paragraph: number,
	chains: StyleChains,
	shift?: SpacingShift
): ParagraphSource | undefined {
	const name = elementName(tree.document, tree.namespaces, node)

	if (name !== "text:p" && name !== "text:h") return undefined

	const pPr = childNamed(tDoc, paragraph, "pPr")
	let direct: Props = new Map()
	const mark: Props = new Map()

	if (pPr >= 0) {
		readProps(tDoc, pPr, direct, PARAGRAPH_SKIPPED)

		const markNode = childNamed(tDoc, pPr, "rPr")

		if (markNode >= 0) readProps(tDoc, markNode, mark)
	}

	// A deleted mark joins the paragraph with the next (OdfEmitter.markProps): no property of the element's.
	mark.delete("del")

	const cap = capBefore(tDoc, paragraph)

	if (cap >= 0) direct = withCapBreak(tDoc, cap, direct, chains)

	// The translation writes both sides beside a table (Translator.addSpacing): nothing is inherited.
	if (shift !== undefined) direct = withoutTableSpacing(direct, shift, undefined)

	return {
		element: name,
		attributes: tree.document.attributes(node).map(attribute => [attribute.name, attribute.value] as const),
		styleName: attributeNamed(tree, node, "text:style-name"),
		pPr: propsKey(withoutNumbering(direct)),
		mark: propsKey(mark),
		listed: direct.has("numPr") || inList(tree, node),
		numPr: direct.get("numPr")
	}
}

// The element starting at a byte offset of a document parsed whole; -1 when none does.
function elementAt(document: XmlDocument, offset: number): number {
	const stack = [document.documentElement()]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		if (document.start(node) === offset) return node

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.start(child) <= offset && document.end(child) > offset) stack.push(child)
		}
	}

	return -1
}

function elementsOf(document: XmlDocument, container: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

// The names of content.xml's reference marks and bookmarks (a range may start in one paragraph and end in another
// written apart from it).
function markNames(content: Uint8Array): { referenceMarks: Set<string>; sourceBookmarks: Set<string> } {
	const referenceMarks = new Set<string>()
	const sourceBookmarks = new Set<string>()

	// Each tag found by its name in the bytes and read alone (the stream is never decoded whole).
	for (const [needle, into] of [
		[encodeUtf8("reference-mark"), referenceMarks],
		[encodeUtf8("bookmark"), sourceBookmarks]
	] as const) {
		for (let at = indexOf(content, needle, 0); at >= 0; at = indexOf(content, needle, at + needle.length)) {
			const open = content.lastIndexOf(0x3c, at)
			const close = content.indexOf(0x3e, at)

			if (open < 0 || close < 0) continue

			const tag = decodeUtf8(content.subarray(open, close + 1))
			const match = /^<[A-Za-z0-9_.-]*:?(reference-mark|bookmark)(?:-start|-end)?\s[^>]*?name="([^"]*)"/u.exec(tag)

			if (match !== null) into.add(unescape(match[2] ?? ""))
		}
	}

	return { referenceMarks, sourceBookmarks }
}

// The field code the translator writes for a field element (its instruction's first word, and for DOCPROPERTY the
// element it names).
function fieldCode(name: string, bytes: string): string {
	if (name === "text:note-ref" || name === "text:reference-ref" || name === "text:bookmark-ref" || name === "text:sequence-ref")
		return referenceCode(name, startTagAttribute(bytes, "reference-format"))
	if (name === "text:date" || name === "text:time") {
		const code = dateCode(name, startTagAttribute(bytes, "fixed"), startTagAttribute(bytes, `${name.slice(5)}-adjust`) !== undefined)

		if (code !== undefined) return code
	}
	if (name === "text:page-number") return "PAGE"
	if (name === "text:bibliography-mark") return "CITATION"
	if (name === "text:sequence") return "SEQ"
	if (FIELDS_AS_TEXT.has(name)) return "DOCVARIABLE"

	return `DOCPROPERTY ${name.replace(":", "_")}`
}

// The translation's fields paired with the source's in order, by code: a source field the translator wrote no field
// for (one shown as nothing) is passed over.
function pairFields(keys: readonly string[], sources: readonly { name: string; bytes: string }[], pool: AtomPool): void {
	let at = 0

	for (const key of keys) {
		const instruction = key.slice("field:".length).split("|")[0] ?? ""
		const words = instruction.split(" ")
		const code = words[0] === "DOCPROPERTY" ? `DOCPROPERTY ${words[1] ?? ""}` : (words[0] ?? "")

		while (at < sources.length && fieldCode(sources[at]?.name ?? "", sources[at]?.bytes ?? "") !== code) at++

		const source = sources[at++]

		if (source === undefined) return

		const atom = { bytes: source.bytes, used: false }

		pool.add(key, atom)

		// A date or time shown as the current one is the same field whatever result an update gave it.
		if (code === "DATE" || code === "TIME") pool.add(`live:${instruction}`, atom)
	}
}

// An attribute of a source element's start tag by its local name, entities left as written (the values read are
// enumerations), undefined when absent.
function startTagAttribute(bytes: string, local: string): string | undefined {
	const end = bytes.indexOf(">")
	const tag = end < 0 ? bytes : bytes.slice(0, end)

	return new RegExp(`\\s(?:[A-Za-z0-9_.-]+:)?${local}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "u").exec(tag)?.slice(1).find(Boolean)
}

// Whether a source element (`name`) is the number of another page than the current one.
function otherPage(document: XmlDocument, namespaces: Namespaces, element: number, name: string): boolean {
	return (
		name === "text:page-number" &&
		ofOtherPage(
			attributeOf(document, namespaces, element, "text:select-page"),
			attributeOf(document, namespaces, element, "text:page-adjust")
		)
	)
}

// A field the translator wrote that holds a source element (cross-references, citations, variables, metadata, dates,
// a header's number of another page).
export function fieldAtom(document: XmlDocument, field: number): boolean {
	const code = document.attribute(field, "w:instr") ?? ""

	return OTHER_PAGE_SWITCH.test(code) || /^\s*(REF|PAGEREF|NOTEREF|CITATION|SEQ|DOCVARIABLE|DOCPROPERTY|DATE|TIME)\s/u.test(code)
}

export function fieldKey(document: XmlDocument, field: number): string {
	return `field:${(document.attribute(field, "w:instr") ?? "").trim().replace(/\s+/gu, " ")}|${document.textContent(field)}`
}

// Whether a source element sits in a list item (its translation's indents may be the list's).
function inList(tree: UnitTree, node: number): boolean {
	for (let at = tree.document.parent(node); at > 0; at = tree.document.parent(at)) {
		const name = elementName(tree.document, tree.namespaces, at)

		if (name === "text:list-item" || name === "text:list-header") return true
	}

	return false
}

// The drawings a block's first paragraph begins with, before anything else in it.
function leadingDrawings(document: XmlDocument, block: number): number[] {
	const drawings: number[] = []
	const paragraph = block < 0 || document.localName(block) === "p" ? block : descendant(document, block, "p")

	for (let child = paragraph < 0 ? -1 : document.firstChildElement(paragraph); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "pPr") continue
		if (local !== "r") return drawings

		for (let item = document.firstChildElement(child); item >= 0; item = document.nextSiblingElement(item)) {
			const kind = document.localName(item)

			if (kind === "rPr") continue
			if (kind !== "drawing") return drawings

			drawings.push(item)
		}
	}

	return drawings
}

// Items by their names, but for a name more than one has.
function uniqueBy<Item>(items: readonly Item[], nameOf: (item: Item) => string | undefined): Map<string, Item> {
	const found = new Map<string, Item>()
	const several = new Set<string>()

	for (const item of items) {
		const name = nameOf(item)

		if (name === undefined || several.has(name)) continue
		if (found.delete(name)) several.add(name)
		else found.set(name, item)
	}

	return found
}

// What a source frame translates to: a drawing, or an equation (a formula object anchored as a character).
function isDrawing(local: string): boolean {
	return local === "drawing" || local === "oMath"
}

function drawingId(document: XmlDocument, drawing: number): string | undefined {
	const docPr = descendant(document, drawing, "docPr")

	return docPr < 0 ? undefined : document.attribute(docPr, "id")
}

// Every element of a part with this local name.
function elementsNamed(document: XmlDocument, local: string): number[] {
	const found: number[] = []

	for (let node = 0; node < document.count; node++)
		if (document.kinds[node] === NodeKind.Element && document.localName(node) === local) found.push(node)

	return found
}

// The outermost elements within `root` whose local names `matches` takes, in order.
function elementsIn(document: XmlDocument, root: number, matches: (local: string) => boolean): number[] {
	return elementsOf(document, root).flatMap(node => (matches(document.localName(node)) ? [node] : elementsIn(document, node, matches)))
}

// The drawing elements of a source element's text, in order.
function drawingElements(source: SourceElement): SourceElement[] {
	return elementsOf(source.document, source.node).flatMap(node => {
		const name = elementName(source.document, source.namespaces, node)

		if (name.startsWith("draw:") || name.startsWith("dr3d:")) return [{ ...source, node }]

		return name === "office:annotation" ? [] : drawingElements({ ...source, node })
	})
}

// A source drawing, what it translated to, and the atom that hands it out.
interface SourceDrawing {
	readonly atom: Atom
	readonly document: XmlDocument
	readonly drawing: number
	readonly element: SourceElement
	readonly link: SourceElement | undefined
}

// A source group, and what it translated to, in order.
interface SourceGroup {
	readonly own: DrawnElement
	readonly document: XmlDocument
	readonly drawings: readonly number[]
	readonly markup: (bytes: string) => string
	used: boolean
}

// Whether a source element is in a paragraph's text, not between paragraphs.
function inParagraph({ document, namespaces, node }: SourceElement): boolean {
	for (let at = document.parent(node); at > 0; at = document.parent(at)) {
		const name = elementName(document, namespaces, at)

		if (name === "text:p" || name === "text:h") return true
		if (name.startsWith("office:") || name.startsWith("table:") || name === "draw:text-box") return false
	}

	return false
}

// The drawing right after another in its paragraph, in its run or the next, or -1.
function drawingAfter(document: XmlDocument, drawing: number): number {
	let next = document.nextSiblingElement(drawing)

	if (next < 0) {
		const run = document.nextSiblingElement(document.parent(drawing))

		if (run < 0 || document.localName(run) !== "r") return -1

		next = document.firstChildElement(run)

		if (next >= 0 && document.localName(next) === "rPr") next = document.nextSiblingElement(next)
	}

	return next >= 0 && document.localName(next) === "drawing" ? next : -1
}

// A drawing's key without its place in the stacking order.
function unstacked(key: string): string {
	return key.replace(/ ?\brelativeHeight=\d+/u, "")
}

// The place in the stacking order (wp:anchor relativeHeight) drawings that follow each other have as one: the lowest's;
// undefined where another drawing comes between them, or they changed theirs.
function stackingOrder(document: XmlDocument, drawings: readonly number[]): number | undefined {
	const heightOf = (drawing: number): number =>
		Number(document.attribute(descendant(document, drawing, "anchor"), "relativeHeight") ?? "0")
	const heights = drawings.map(heightOf)
	const lowest = heights[0] ?? 0
	const highest = heights.at(-1) ?? 0

	if (heights.some((height, k) => k > 0 && height < (heights[k - 1] ?? 0))) return undefined
	if (lowest === highest) return lowest

	for (const other of elementsNamed(document, "drawing")) {
		if (drawings.includes(other)) continue

		const height = heightOf(other)
		const before = other < (drawings[0] ?? -1)

		if ((height > lowest || (height === lowest && !before)) && (height < highest || (height === highest && before))) return undefined
	}

	return lowest
}

// A drawing's key: its markup without the ids that only number drawings, pictures by the package entry they show.
// `shell`: without a text box's content (txbxContent), for a text box the edit wrote into.
function drawingKey(
	document: XmlDocument,
	drawing: number,
	rels: Map<string, { target: string }>,
	translation: OdtTranslation,
	shell = false
): string {
	const walk = (at: number): string => {
		const local = document.localName(at)

		if (shell && local === "txbxContent") return "<txbxContent>"
		const out: string[] = []

		for (const attribute of document.attributes(at)) {
			const name = attribute.name

			if (name.startsWith("xmlns")) continue
			if ((local === "docPr" || local === "cNvPr") && (name === "id" || name === "name")) continue

			if (name === "r:embed" || name === "r:link" || name === "r:id") {
				const target = rels.get(attribute.value)?.target ?? attribute.value
				const part = target.startsWith("/") ? target.slice(1) : `word/${target}`

				out.push(`${name}=${translation.media.get(part) ?? part}`)
			} else out.push(`${name}=${attribute.value}`)
		}

		let children = ""

		for (let child = document.firstChildElement(at); child >= 0; child = document.nextSiblingElement(child)) children += walk(child)

		return `<${local} ${out.sort().join(" ")}>${children}${document.firstChildElement(at) < 0 ? document.textContent(at) : ""}`
	}

	return walk(drawing)
}

function takenNames(plan: OdtPlan): Set<string> {
	const taken = new Set<string>()
	const scan = (bytes: Uint8Array, until: number): void => {
		const text = decodeUtf8(bytes.subarray(0, until < 0 ? bytes.length : until))

		for (const match of text.matchAll(/:name="([^"]*)"/gu)) taken.add(match[1] ?? "")
	}

	scan(plan.contentBytes, plan.prologueDocument.end(plan.prologueDocument.documentElement()))
	scan(plan.stylesBytes, -1)

	return taken
}

// Attribute markup ( name="value"...) sorted by name, as StyleRegistry keys take it.
function sortedAttributesOf(markup: string): string {
	return [...markup.matchAll(/\s([^\s=]+)="([^"]*)"/gu)]
		.sort((a, b) => ((a[1] ?? "") < (b[1] ?? "") ? -1 : (a[1] ?? "") > (b[1] ?? "") ? 1 : 0))
		.map(match => ` ${match[1] ?? ""}="${match[2] ?? ""}"`)
		.join("")
}

function sorted(attributes: ReadonlyMap<string, string>): string {
	return [...attributes]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => ` ${name}="${esc(value)}"`)
		.join("")
}

function samePropertyValue(a: PropertyValue, b: PropertyValue): boolean {
	return a.children === b.children && JSON.stringify([...a.attributes].sort()) === JSON.stringify([...b.attributes].sort())
}

// A list style for a w:num the edit added: the translation's own where it restarts one of its lists the text written
// sees (`seen`), else written from its definition's levels (Part 3 §16.32), a level the w:num redefines (w:lvlOverride/w:lvl, §17.9.8) as it
// gives it: ODF has no per-list level, so such a w:num takes a list style of its own.
function newListStyle(
	numbering: XmlDocument,
	numId: string,
	translation: OdtTranslation,
	seen: (list: { readonly style: string; readonly scope: StyleScope }) => boolean,
	registry: StyleRegistry,
	fonts: { face(family: string): string },
	declarations: string
): ListTarget | undefined {
	const root = numbering.documentElement()
	let abstractId: string | undefined
	const redefined = new Map<string, number>()

	for (let child = numbering.firstChildElement(root); child >= 0; child = numbering.nextSiblingElement(child)) {
		if (numbering.localName(child) !== "num" || numbering.attribute(child, "w:numId") !== numId) continue

		abstractId = numbering.attribute(childNamed(numbering, child, "abstractNumId"), "w:val")
		redefined.clear()

		for (let override = numbering.firstChildElement(child); override >= 0; override = numbering.nextSiblingElement(override)) {
			const level = numbering.localName(override) === "lvlOverride" ? childNamed(numbering, override, "lvl") : -1

			if (level >= 0) redefined.set(numbering.attribute(override, "w:ilvl") ?? "0", level)
		}
	}

	if (abstractId === undefined) return undefined

	// An abstract definition the translation made: its list style (a new instance of it).
	const translated = redefined.size === 0 ? translation.parts.get("word/numbering.xml") : undefined

	if (translated instanceof Uint8Array) {
		const document = parseXml(translated)
		const translatedRoot = document.documentElement()

		for (let child = document.firstChildElement(translatedRoot); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) !== "num") continue
			if (document.attribute(childNamed(document, child, "abstractNumId"), "w:val") !== abstractId) continue

			const known = translation.numbering.get(Number(document.attribute(child, "w:numId") ?? ""))

			if (known !== undefined && known.style !== "\u0000outline" && seen(known)) return { style: known.style, outline: false }
		}
	}

	let abstract = -1

	for (let child = numbering.firstChildElement(root); child >= 0; child = numbering.nextSiblingElement(child)) {
		if (numbering.localName(child) === "abstractNum" && numbering.attribute(child, "w:abstractNumId") === abstractId) abstract = child
	}

	if (abstract < 0) return undefined

	let levels = ""

	for (let level = numbering.firstChildElement(abstract); level >= 0; level = numbering.nextSiblingElement(level)) {
		if (numbering.localName(level) !== "lvl") continue

		const markup = levelStyle(
			numbering,
			redefined.get(numbering.attribute(level, "w:ilvl") ?? "0") ?? level,
			fonts,
			"text:list-level-style",
			{ stops: true }
		)

		if (markup === undefined) return undefined

		levels += markup
	}

	const style = registry.element(
		`list\u0000${levels}`,
		"L",
		name => `<text:list-style${declarations} style:name="${esc(name)}">${levels}</text:list-style>`
	)

	return { style, outline: false }
}

// w:numFmt as style:num-format: the first ODF format that reads as it (lists.ts LIST_FORMATS). decimalFullWidth2
// draws as decimalFullWidth, taiwaneseCountingThousand as chineseCountingThousand, and so do japaneseCounting,
// chineseCounting and taiwaneseCounting up to 99.
const ODF_LIST_FORMATS: ReadonlyMap<string, string> = new Map([
	...Object.entries(LIST_FORMATS)
		.map(([odf, word]) => [word, odf] as const)
		.reverse(),
	["decimalFullWidth2", "1, 2, 3, ..."],
	["japaneseCounting", "一, 二, 三, ..."],
	["chineseCounting", "一, 二, 三, ..."],
	["taiwaneseCounting", "一, 二, 三, ..."],
	["taiwaneseCountingThousand", "一, 二, 三, ..."]
])

// Word's strings for a custom w:numFmt/@w:format ([MS-DOCX] §2.4) as the w:numFmt they name, where ODF_LIST_FORMATS has
// it.
const CUSTOM_FORMATS: ReadonlyMap<string, string> = new Map([
	["", "none"],
	["1", "decimal"],
	["a", "lowerLetter"],
	["A", "upperLetter"],
	["i", "lowerRoman"],
	["I", "upperRoman"],
	["1st, 2nd, 3rd, ...", "ordinal"],
	["One, Two, Three, ...", "cardinalText"],
	["First, Second, Third, ...", "ordinalText"],
	["01, 02, 03, ...", "decimalZero"],
	["\uff11, \uff12, \uff13, ...", "decimalFullWidth"],
	["①, ②, ③, ...", "decimalEnclosedCircle"],
	["*, †, ‡, ...", "chicago"],
	["א, י, ק, ...", "hebrew1"],
	["१, २, ३, ...", "hindiNumbers"],
	["一, 二, 三, ...", "japaneseCounting"],
	["일, 이, 삼, ...", "koreanCounting"],
	["ㄱ, ㄴ, ㄷ, ...", "chosung"],
	["가, 나, 다, ...", "ganada"],
	["ア, イ, ウ, ...", "aiueoFullWidth"],
	["ｱ, ｲ, ｳ, ...", "aiueo"],
	["イ, ロ, ハ, ...", "irohaFullWidth"],
	["ｲ, ﾛ, ﾊ, ...", "iroha"]
])

// A w:lvl as an ODF list level style (Part 3 §16.33 to §16.35, §16.37), "" for a level past the nine ODF has; undefined for
// what has no form. `element`: text:list-level-style (a list style's -bullet/-number) or text:outline-level-style.
// `fallback`: the style:num-format of a number format without one. `stops`: with the tab stop after the label
// (w:val="num"), which no paragraph can clear in ODF as one can in Word.
export function levelStyle(
	numbering: XmlDocument,
	level: number,
	fonts: { face(family: string): string },
	element: "text:list-level-style" | "text:outline-level-style",
	{ fallback, stops = false }: { readonly fallback?: string; readonly stops?: boolean } = {}
): string | undefined {
	const ilvl = Number(numbering.attribute(level, "w:ilvl") ?? "0")
	const value = (local: string): string | undefined => numbering.attribute(childNamed(numbering, level, local), "w:val")
	const numFmt = levelNumberFormat(numbering, level)
	const format = numbering.attribute(numFmt, "w:val") ?? "decimal"
	const text = value("lvlText") ?? ""
	const start = value("start") ?? "1"
	const suffix = value("suff") ?? "tab"
	const jc = value("lvlJc") ?? "left"
	const pPr = childNamed(numbering, level, "pPr")
	const rPr = childNamed(numbering, level, "rPr")
	const ind = pPr < 0 ? -1 : childNamed(numbering, pPr, "ind")
	const left = Number(numbering.attribute(ind, "w:left") ?? numbering.attribute(ind, "w:start") ?? "0") / 20
	const hanging = Number(numbering.attribute(ind, "w:hanging") ?? "0") / 20
	const firstLine =
		numbering.attribute(ind, "w:firstLine") === undefined ? -hanging : Number(numbering.attribute(ind, "w:firstLine")) / 20
	const font = rPr < 0 ? undefined : numbering.attribute(childNamed(numbering, rPr, "rFonts"), "w:ascii")
	const followed = suffix === "space" ? "space" : suffix === "nothing" ? "nothing" : "listtab"
	// Only a label followed by a tab has a stop (lists.ts levelXml).
	const tab =
		stops && followed === "listtab" && pPr >= 0
			? elementsOf(numbering, childNamed(numbering, pPr, "tabs")).find(stop => numbering.attribute(stop, "w:val") === "num")
			: undefined
	const stop = tab === undefined ? "" : ` text:list-tab-stop-position="${Number(numbering.attribute(tab, "w:pos") ?? "0") / 20}pt"`
	const properties = `<style:list-level-properties text:list-level-position-and-space-mode="label-alignment"${jc === "left" ? "" : ` fo:text-align="${jc === "center" ? "center" : "end"}"`}><style:list-level-label-alignment text:label-followed-by="${followed}"${stop} fo:margin-left="${left}pt" fo:text-indent="${firstLine}pt"/></style:list-level-properties>`

	if (ilvl < 0 || ilvl > 8) return ""

	if (format === "bullet") {
		if (element === "text:outline-level-style") return undefined

		return `<text:list-level-style-bullet text:level="${ilvl + 1}" text:bullet-char="${esc(text === "" ? "•" : text)}">${properties}${font === undefined ? "" : `<style:text-properties style:font-name="${esc(fonts.face(font))}"/>`}</text:list-level-style-bullet>`
	}

	const pattern = numbering.attribute(numFmt, "w:format")
	const sequence = libreOfficeFormat(pattern)
	const word = (format === "custom" && pattern !== undefined ? CUSTOM_FORMATS.get(pattern) : undefined) ?? format
	const numFormat = sequence?.odf ?? ODF_LIST_FORMATS.get(word) ?? wordFormatSequence(word)?.odf ?? fallback

	if (numFormat === undefined) return undefined

	// Word's letters repeat past z (aa, bb): style:num-letter-sync; LibreOffice's own continue (aa, ab).
	const sync = sequence === undefined && (numFormat === "a" || numFormat === "A") ? ' style:num-letter-sync="true"' : ""

	// lvlText "%1." with the levels it shows: the prefix, the levels from the first shown to this one, the suffix.
	const match = /^([^%]*)((?:%\d[^%]*?)*%\d)?([^%]*)$/u.exec(text)

	if (match === null) return undefined

	const label = match[2] ?? ""
	const shown = Array.from(label.matchAll(/%(\d)/gu), marker => Number(marker[1]))
	const display = shown.length === 0 ? 0 : ilvl + 2 - Math.max(1, Math.min(...shown))

	if (shown.length > 0 && shown[shown.length - 1] !== ilvl + 1) return undefined

	// Levels skipped or joined with anything but ".": the whole label as LibreOffice writes it. What is left without it is
	// what prefix, suffix and levels shown can say.
	const joined = shown.map((_level, k) => `%${ilvl + 2 - shown.length + k}`).join(".")
	const whole = label === joined ? "" : ` loext:num-list-format="${esc(text.replace(/%\d/gu, "$&%"))}" xmlns:loext="${OdfNs.loext}"`
	const tag = element === "text:outline-level-style" ? element : "text:list-level-style-number"

	return `<${tag} text:level="${ilvl + 1}" style:num-format="${esc(numFormat)}"${sync}${match[1] === "" ? "" : ` style:num-prefix="${esc(match[1] ?? "")}"`}${match[3] === "" ? "" : ` style:num-suffix="${esc(match[3] ?? "")}"`}${display > 1 ? ` text:display-levels="${display}"` : ""}${whole}${start === "1" ? "" : ` text:start-value="${esc(start)}"`}>${properties}</${tag}>`
}

// Segments' spans in the written stream: each moved by the replacements of others before it, grown by its own (one
// pass over both, in order; a segment's own replacements lie within it).
function movedAll(segments: readonly Segment[], replacements: readonly Replacement[]): Segment[] {
	const order = [...segments].sort((a, b) => a.start - b.start || a.end - b.end || a.from - b.from)
	// What several segments put in one place stands in their order.
	const places = new Map(order.map((segment, k) => [segment.id, k]))
	const place = (id: number): number => places.get(id) ?? -1
	const deltas = replacements
		.map(replacement => ({
			end: replacement.end,
			segment: replacement.segment ?? -1,
			delta: encodeUtf8(replacement.text).length - (replacement.end - replacement.start)
		}))
		.sort((a, b) => a.end - b.end || place(a.segment) - place(b.segment))
	const own = new Map<number, number>()
	const byId = new Map(segments.map(segment => [segment.id, segment]))
	// A segment's own replacements ending at its start (an insertion there): counted as its growth, not its move.
	const early = new Map<number, number>()

	for (const delta of deltas) {
		own.set(delta.segment, (own.get(delta.segment) ?? 0) + delta.delta)

		const segment = byId.get(delta.segment)

		if (segment !== undefined && delta.end <= segment.start) early.set(delta.segment, (early.get(delta.segment) ?? 0) + delta.delta)
	}

	const out = new Map<number, Segment>()
	let total = 0
	let k = 0

	for (const [at, segment] of order.entries()) {
		for (let next; (next = deltas[k]) !== undefined; k++) {
			if (next.end > segment.start || (next.end === segment.start && place(next.segment) > at)) break

			total += next.delta
		}

		const start = segment.start + total - (early.get(segment.id) ?? 0)

		out.set(segment.id, { ...segment, start, end: start + (segment.end - segment.start) + (own.get(segment.id) ?? 0) })
	}

	return segments.map(segment => out.get(segment.id) ?? segment)
}

// Per source, the own sizes read for its JPEGs past the bytes the translation sniffed (null: none could be read): the
// saves of one source share them.
const croppedSizes = new WeakMap<OdtSource, Map<string, PictureSize | null>>()
const SRC_RECT = encodeUtf8("srcRect")

// The own sizes fo:clip needs of the source JPEGs the edited parts crop (a:srcRect not all zero) that the translation
// left unsized (it sizes them only where a style of the source crops or a bitmap fill names them).
async function sizeCroppedPictures(plan: OdtPlan, job: RtfJob | undefined): Promise<void> {
	const { translation, source } = plan
	let relsOf: ((part: string) => Relationships) | undefined
	const wanted = new Set<string>()

	for (const [name, bytes] of plan.edits.parts) {
		if (!name.endsWith(".xml") || indexOf(bytes, SRC_RECT, 0) < 0) continue

		const document = plan.editedXml(name)

		if (document === undefined) continue

		let rels: Relationships | undefined

		for (let node = 0; node < document.count; node++) {
			if (document.kinds[node] !== NodeKind.Element || document.localName(node) !== "srcRect") continue
			if (!["l", "t", "r", "b"].some(side => Math.round(Number(document.attribute(node, side) ?? 0)) !== 0)) continue

			const parent = document.parent(node)
			let blip = parent < 0 ? -1 : document.firstChildElement(parent)

			while (blip >= 0 && document.localName(blip) !== "blip") blip = document.nextSiblingElement(blip)

			const id = blip < 0 ? undefined : document.attribute(blip, "r:embed")

			if (id === undefined) continue

			relsOf ??= partRelationships(relationshipsOf(plan.editedPart(RELS_PART)), part => plan.editedPart(part))
			rels ??= relsOf(name)

			const relationship = rels.get(id)

			if (relationship === undefined || relationship.external) continue

			const part = relationship.target.startsWith("/") ? relationship.target.slice(1) : `word/${relationship.target}`
			const media = part.endsWith(".jpeg") ? translation.media.get(part) : undefined

			if (media !== undefined && translation.pictureSizes?.has(media) !== true && translation.unsizedPictures?.has(media) !== true)
				wanted.add(media)
		}
	}

	if (wanted.size === 0) return

	let sizes = croppedSizes.get(source)

	if (sizes === undefined) {
		sizes = new Map()
		croppedSizes.set(source, sizes)
	}

	const clock = job === undefined ? undefined : sliceClock(job.aborting)

	for (const media of wanted) {
		let size = sizes.get(media)

		if (size === undefined) {
			size = (await jpegSize(source.archive, media, clock)) ?? null
			sizes.set(media, size)
		}

		if (size !== null) plan.pictureSizes.set(media, size)
	}
}

// Writes the edited document as ODT; refuses (OdtWriteRefusal) what it cannot write as edited, and any failure on the
// way is such a refusal. `turns`: in slices. `now`: the save time in epoch milliseconds (meta.xml's dc:date).
export async function writeOdt(
	source: OdtSource,
	edits: OdtEdits,
	options: { readonly turns?: RtfTurns; readonly spanProof?: boolean; readonly now?: () => number } = {}
): Promise<OdtWritten> {
	const tries: SaveTries = { taken: false, repaged: false, regional: undefined }
	let refusal: OdtWriteRefusal | undefined

	for (const [k, how] of [WAYS[0], ...WAYS].entries()) {
		// The first way again where the headers and footers the edit made took its place.
		if (k === 1 && tries.regional !== true) continue
		if ((how.eachSection && !tries.repaged) || (how.plain && !tries.taken)) continue
		if (how.regional && !how.plain && tries.regional === true) continue

		try {
			return await write(source, edits, options, tries, how)
		} catch (error) {
			if (error instanceof RtfAborted) throw error

			// Why it was refused at first stays the reason.
			refusal ??=
				error instanceof OdtWriteRefusal
					? error
					: new OdtWriteRefusal("failed", error instanceof Error ? `${error.name}: ${error.message}` : String(error))
		}
	}

	throw refusal ?? new OdtWriteRefusal("failed", "nothing was written")
}

// What the writes of a save so far did: took a step it can do without (WriteMode.plain), or found the edit's sections
// other than the source's.
interface SaveTries {
	taken: boolean
	repaged: boolean
	// Whether the edit made or took out headers and footers, which the first write then writes (WriteMode.regional); undefined
	// until that has read it.
	regional: boolean | undefined
}

type SaveWay = Required<Pick<WriteMode, "plain" | "eachSection" | "regional">>

// How a save is made, and made again where it is refused: with each section written on its own, which gives nothing up,
// before without the steps it can do without.
const WAYS: readonly [SaveWay, ...SaveWay[]] = [
	{ plain: false, eachSection: false, regional: false },
	{ plain: false, eachSection: true, regional: false },
	{ plain: true, eachSection: false, regional: false },
	{ plain: true, eachSection: true, regional: false },
	{ plain: false, eachSection: true, regional: true },
	{ plain: true, eachSection: true, regional: true }
]

async function write(
	source: OdtSource,
	edits: OdtEdits,
	options: { readonly turns?: RtfTurns; readonly spanProof?: boolean; readonly now?: () => number },
	tries: SaveTries,
	how: SaveWay
): Promise<OdtWritten> {
	if (edits.parts.size === 0 && (edits.removed?.length ?? 0) === 0) return { bytes: source.bytes, written: 0, rounds: 0 }

	// The package's other entries are copied as stored: META-INF/documentsignatures.xml would keep digests the edit
	// no longer matches (the document opens view-only: odtGate).
	if (source.translation.facts.signed)
		throw new OdtWriteRefusal("signed", "The document is digitally signed: an edit saved in place would invalidate its signatures")

	// Read once, on the first round that writes; every round writes the same.
	let meta: Promise<Uint8Array | undefined> | undefined

	const job = jobOf(options.turns)
	let plan = await OdtPlan.create(source, edits, job)
	const pointed = odfVersion(plan.rootOpen) < 1.2 ? pointComments(source.translation, edits) : undefined
	const notices: OdtWriteNotice[] = pointed !== undefined && pointed.count > 0 ? [{ kind: "commentPoint", count: pointed.count }] : []

	if (pointed !== undefined && pointed.count > 0) plan = await OdtPlan.create(source, pointed.edits, job)

	await plan.preload(job)
	await sizeCroppedPictures(plan, job)
	await turn(job)

	let doc: EditedDocument | undefined
	let expected: { blocks: string[]; sections: string[] } | undefined
	const forced = new Set<number>()
	// Set once a save did not read back: its edited cells' lists are written anew then, those kept left as they say.
	let plainLists = false
	// Set once its sections did not: headers and footers are written anew then (WriteMode.stories).
	let stories = false
	const first = tries.regional === undefined

	for (let round = 1; round <= MAX_ROUNDS; round++) {
		await turn(job)

		if (doc === undefined) {
			await plan.restyle(job)
			await plan.preload(job)
			doc = new EditedDocument(plan)
			doc.expected = expected
		}

		const mode: WriteMode = {
			prove: false,
			forced,
			plainLists,
			stories,
			...how,
			...(first && tries.regional === true ? { eachSection: true, regional: true } : {})
		}
		const written = await writeRound(source, plan, doc, mode, options.spanProof !== false, job, tries)
		const { result, span } = written

		expected = written.expected

		const loosely = how.plain ? looselyExpectedOf(plan, doc, result, job) : undefined

		// The write's parsed bodies, unit trees and style sheet make way for the proof's reading (a next round reads
		// them again).
		doc = undefined
		plan.release(true)

		if (!result.contentChanged) {
			// Nothing to write: the edit reads as the source does (its parts the translation's, byte for byte).
			const unchanged = await verify(expected, result, source.bytes, source.archive, job, undefined, loosely)

			tries.taken ||= unchanged.again.size > 0

			if (unchanged.again.size === 0 && unchanged.wrong.size === 0) return { bytes: source.bytes, written: 0, rounds: round, notices }
			if (unchanged.wrong.size > 0 && !(plainLists && (stories || !unchanged.wrongSections))) {
				if (unchanged.wrongSections && !stories) stories = true
				else plainLists = true

				forced.clear()
				round = 0

				continue
			}
			if (unchanged.wrong.size > 0)
				throw new OdtWriteRefusal("proof", unchanged.message ?? "the edit does not read back", unchanged.detail)

			for (const unit of unchanged.again) forced.add(unit)

			continue
		}

		const { content, styles } = result

		meta ??= savedMeta(source, new Date((options.now ?? Date.now)()).toISOString())

		const metaBytes = await meta
		const { bytes: packaged, manifest } = await writePackage(source, content, styles, metaBytes, result.pictures, job)

		await turn(job)

		if (
			span !== undefined &&
			content instanceof BytePieces &&
			(await proveSpans(span, expected, content, packaged, source.archive, manifest, metaBytes, job))
		)
			return { bytes: packaged, written: result.written, rounds: round, proof: "span", notices }

		const checked = await verify(expected, result, packaged, source.archive, job, undefined, loosely)

		tries.taken ||= checked.again.size > 0

		// A block written anew may read differently for a kept list before it that does: judged once that is written too.
		if (checked.wrong.size > 0 && (checked.again.size === 0 || round === MAX_ROUNDS)) {
			if (!(plainLists && (stories || !checked.wrongSections))) {
				if (checked.wrongSections && !stories) stories = true
				else plainLists = true

				forced.clear()
				round = 0

				continue
			}

			throw new OdtWriteRefusal("proof", checked.message ?? "the written file reads differently", checked.detail)
		}
		if (checked.again.size === 0) return { bytes: packaged, written: result.written, rounds: round, proof: "whole", notices }

		for (const unit of checked.again) forced.add(unit)
	}

	throw new OdtWriteRefusal("proof", "the written file does not settle")
}

// One round's write. The OdtWrite lives only in this frame, so it is collectable once the round moves on to its proof.
async function writeRound(
	source: OdtSource,
	plan: OdtPlan,
	doc: EditedDocument,
	mode: WriteMode,
	spanProof: boolean,
	job: RtfJob | undefined,
	tries: SaveTries
): Promise<{
	readonly result: WriteResult
	readonly expected: { blocks: string[]; sections: string[] }
	readonly span: SpanPlan | undefined
}> {
	const write = new OdtWrite(doc, mode, tries)
	const result = await write.run(job).finally(() => {
		tries.repaged ||= doc.repaged
	})
	const expected = await expectedOf(plan, doc, result, job)
	const span = !spanProof || !result.contentChanged ? undefined : write.spanPlan(result, await sourcePackage(source))

	return { result, expected, span }
}

// Both proofs of `written` as the file of `edits` (bytes the writer need not have written: what a test hands in):
// whether the span proof proves it, and the whole file's verdict ("done", "again", or why it refuses).
export async function proveOdtWritten(
	source: OdtSource,
	edits: OdtEdits,
	written: Uint8Array
): Promise<{ readonly span: boolean; readonly whole: string }> {
	const plan = await OdtPlan.create(source, edits, undefined)
	const doc = new EditedDocument(plan)
	const write = new OdtWrite(doc, { prove: false, forced: new Set(), plainLists: false, eachSection: false })
	const result = await write.run(undefined)
	const expected = await expectedOf(plan, doc, result, undefined)
	const spanned = result.contentChanged ? write.spanPlan(result, await sourcePackage(source)) : undefined
	const span =
		spanned !== undefined &&
		result.content instanceof BytePieces &&
		(await proveSpans(
			spanned,
			expected,
			result.content,
			written,
			source.archive,
			await expectedManifest(source),
			await expectedMeta(source, written),
			undefined
		))

	try {
		const checked = await verify(expected, result, written, source.archive, undefined)

		return { span, whole: checked.wrong.size > 0 ? (checked.message ?? "wrong") : checked.again.size > 0 ? "again" : "done" }
	} catch (error) {
		if (!(error instanceof OdtWriteRefusal)) throw error

		return { span, whole: error.message }
	}
}

// Gate 1: every block rewritten from its translation, in place, and read back; the top-level blocks that do not come
// back as they were (or hold what a rewrite would lose, or show approximated) are locked.
export async function proveOdt(source: OdtSource, turns?: RtfTurns): Promise<OdtProofResult> {
	const job = jobOf(turns)
	const plan = await OdtPlan.create(source, { parts: new Map() }, job)

	await plan.preload(job)
	await turn(job)

	const doc = new EditedDocument(plan)
	const result = await new OdtWrite(doc, { prove: true, forced: new Set(), plainLists: false, eachSection: false }).run(job)
	const lockedUnits = new Set<number>(result.failed.keys())
	const cells: TableMeanings = new Map()
	const expected = result.contentChanged ? await expectedOf(plan, doc, result, job, cells) : undefined

	// What the write parsed besides the bodies (unit trees, the style sheet) makes way for the proof's reading.
	plan.release(true)
	const reasons = new Map<number, string>(result.failed)

	// Read before the release where the content changed, and only then.
	if (expected !== undefined) {
		const { content, styles } = result
		// Gate 1 proves the blocks only: meta.xml is copied.
		const { bytes: packaged } = await writePackage(source, content, styles, undefined, result.pictures, job)

		await turn(job)

		try {
			const checked = await verify(expected, result, packaged, source.archive, job, cells)

			// Kept units that read differently (a neighbour's rewrite reached them) and units whose blocks did not pair
			// lock whole; a rewritten block that reads differently locks alone.
			for (const unit of [...checked.again, ...[...checked.wrongBlocks].filter(block => block < 0).map(block => -1 - block)]) {
				lockedUnits.add(unit)
				reasons.set(unit, "proof")
			}

			// A table whose cells' paragraphs alone read differently keeps the rest of it: those lock.
			for (const block of checked.wrongBlocks) {
				if (block < 0) continue

				const wrong = checked.wrongParagraphs.get(block)
				const paragraphs = wrong === undefined ? [] : paragraphsIn(doc.tBody, doc.tBlocks[block] ?? -1)

				if (wrong === undefined) result.failedBlocks.set(block, "proof")
				else for (const index of wrong) result.failedParagraphs.set(paragraphs[index] ?? -1, "proof")
			}

			// A reading that differs where no segment says: every rewritten unit is suspect.
			if (checked.wrong.has(-1))
				for (const segment of result.segments)
					if (segment.kind === "written") for (const unit of segment.units) lockedUnits.add(unit.index)
		} catch (error) {
			if (!(error instanceof OdtWriteRefusal)) throw error

			for (const segment of result.segments) for (const unit of segment.units) lockedUnits.add(unit.index)
		}
	}

	const locked: RtfLockedBlock[] = []
	const why: string[] = []
	// With the drop cap before it, a paragraph of its own.
	const lock = (block: number): void => {
		const cap = capBefore(doc.tBody, block)

		if (cap >= 0) locked.push({ part: BODY_PART, offset: doc.tBody.start(cap) })

		locked.push({ part: BODY_PART, offset: doc.tBody.start(block) })
	}

	for (const unit of plan.units) {
		const whole = lockedUnits.has(unit.index)

		for (let k = unit.origin.first; k < unit.origin.first + unit.origin.count; k++) {
			const block = doc.tBlocks[k]
			const single = result.failedBlocks.get(k)

			if (block === undefined || (!whole && single === undefined)) continue

			lock(block)
		}

		if (whole) why.push(reasons.get(unit.index) ?? "proof")
		else {
			for (let k = unit.origin.first; k < unit.origin.first + unit.origin.count; k++) {
				const single = result.failedBlocks.get(k)

				if (single !== undefined) why.push(single)
			}
		}
	}

	for (const [paragraph, reason] of result.failedParagraphs) {
		if (paragraph < 0) continue

		lock(paragraph)
		why.push(reason)
	}

	return { locked, written: result.written, reasons: why }
}

// An attribute of the style (or `space`) namespace to write into an existing start tag of styles.xml: under the
// prefix the document binds to it there, else under one the tag declares (`declare`), as written elements declare
// theirs. `present`: the tag has it already.
interface StyleAttribute {
	readonly name: string
	readonly declare: string
	readonly present?: boolean
}

function styleAttribute(namespaces: Namespaces, node: number, local: string, space: "style" | "text" = "style"): StyleAttribute {
	const document = namespaces.document

	// One already there is replaced under its own name.
	for (const attribute of document.attributes(node))
		if (canonicalAttribute(namespaces, node, attribute.name) === `${space}:${local}`)
			return { name: attribute.name, declare: "", present: true }

	const scope = namespaces.inScope(node)

	for (const [prefix, uri] of scope) if (prefix !== "" && uri === OdfNs[space]) return { name: `${prefix}:${local}`, declare: "" }

	let prefix: string = space

	for (let k = 1; scope.has(prefix); k++) prefix = `${space}${k}`

	return { name: `${prefix}:${local}`, declare: ` xmlns:${prefix}="${OdfNs[space]}"` }
}

// Each note number format and footnote restart as the attribute value an OpenDocument text reads back as it.
const inverse = (table: Readonly<Record<string, string>>): ReadonlyMap<string, string> =>
	new Map(Object.entries(table).map(([odf, wml]) => [wml, odf]))
const NOTE_FORMATS = inverse(NUMBER_FORMATS)
const NOTE_RESTART_VALUES = inverse(NOTE_RESTARTS)

// The text:notes-configuration attribute values an absent attribute reads as (Part 3 §16.29.3).
const NOTES_DEFAULTS: ReadonlyMap<string, string | undefined> = new Map([
	["style:num-format", "1"],
	["text:start-value", undefined],
	["text:start-numbering-at", "document"]
])

// The text:notes-configuration attributes (canonical name -> value, undefined for none) of the note numbering fields
// an edit changed, a field it left having none; refused where ODF has no form for it. `restartedAt`: the source's
// text:start-numbering-at for footnotes.
function notesConfiguration(
	kind: "footnote" | "endnote",
	numbering: Partial<NoteNumbering>,
	restartedAt: string | undefined
): ReadonlyMap<string, string | undefined> {
	const attributes = new Map<string, string | undefined>()

	if (numbering.format !== undefined) {
		const format = NOTE_FORMATS.get(numbering.format)

		if (format === undefined)
			throw new OdtWriteRefusal("settings", `${kind}s numbered ${numbering.format} have no form in an OpenDocument text`)

		attributes.set("style:num-format", format)
	}

	if (numbering.start !== undefined) {
		const start = Number(numbering.start)

		if (!Number.isInteger(start) || start < 1)
			throw new OdtWriteRefusal("settings", `${kind}s numbered from ${numbering.start} have no form in an OpenDocument text`)

		// The number before the first (translate.ts notesProperties).
		attributes.set("text:start-value", start === 1 ? undefined : String(start - 1))
	}

	if (numbering.restart !== undefined) {
		const restart = NOTE_RESTART_VALUES.get(numbering.restart)

		// Endnotes number through the document (text:start-numbering-at is the footnotes'); "chapter" restarts at each
		// chapter heading, not each section: kept where the source restarts so, never written for a section restart.
		if (restart === undefined || (kind === "endnote" && restart !== "document") || (restart === "chapter" && restartedAt !== "chapter"))
			throw new OdtWriteRefusal("settings", `${kind}s restarting ${numbering.restart} have no form in an OpenDocument text`)
		if (kind === "footnote") attributes.set("text:start-numbering-at", restart)
	}

	return attributes
}

// Markup starting with a start tag whose attribute `name` (one already there, of a name with no regex
// metacharacter but ".") is dropped, then `added` (attributes) put at its end.
function retag(text: string, name: string, present: boolean, added: string): string {
	return text.replace(/^<[^>]*>/u, open => {
		const kept = present ? open.replace(new RegExp(`\\s${name.replaceAll(".", "\\.")}\\s*=\\s*("[^"]*"|'[^']*')`, "u"), "") : open

		return added === "" ? kept : kept.replace(/\s*(\/?>)$/u, `${added}$1`)
	})
}

// Markup starting with a style:page-layout start tag (its style:page-usage `usage`), its pages mirrored (an
// all-pages layout) or no longer.
function mirroredTag(text: string, on: boolean, usage: string | undefined, attribute: StyleAttribute): string {
	if (on && (usage ?? "all") === "all")
		return retag(text, attribute.name, usage !== undefined, `${attribute.declare} ${attribute.name}="mirrored"`)
	if (!on && usage === "mirrored") return retag(text, attribute.name, true, "")

	return text
}

// An index element a rewrite drops (or a list written anew): its element in its unit's tree, its first source block (an
// index into tBlocks), and the edited blocks written in its place, their characters styled as in `texts`.
interface DroppedIndex {
	readonly root: number
	readonly first: number
	readonly kept: readonly number[]
	readonly texts?: (node: number) => SourceText | undefined
}
